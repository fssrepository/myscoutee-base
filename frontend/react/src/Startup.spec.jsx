// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { application, configure } from './runtime/options.js';
import { Injector } from './runtime/services.js';

const environment = {
  activitiesDataSource: 'http', apiBaseUrl: '/api', bootstrapOffsetInDays: 0,
  serviceWorkerEnabled: false, firebaseLoginEnabled: false, firebaseMessagingEnabled: false
};
const options = { storagePrefix: 'react-startup', productName: 'Startup' };
configure(environment, options);
const { initialize } = await import('./runtime/platform');
const { Application } = await import('./Application');
const { ADAPTER_MODE_LOADERS } = await import('@shared/core/base/adapter-loaders');
const { ROUTE_CONFIG } = await import('@shared/core/base/config');
const { DeploymentConfigurationService } = await import('@shared/core/base/services/platform/deployment-configuration.service');
const { SessionService } = await import('@shared/core/base/services/accounts/session.service');
const { I18nService } = await import('@shared/core/base/services/localization/i18n.service');
const { PwaService } = await import('@shared/core/base/services/platform/pwa.service');
const originalRoutes = ROUTE_CONFIG.entries;
let services, loadTranslations, restoreSession, loadDeployment;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  history.replaceState(null, '', '/entry');
  document.head.innerHTML = '<base href="/">';
  environment.activitiesDataSource = 'http';
  ROUTE_CONFIG.entries = [...originalRoutes];
  loadTranslations = vi.spyOn(I18nService.prototype, 'initialize').mockResolvedValue();
  restoreSession = vi.spyOn(SessionService.prototype, 'ensureSession').mockResolvedValue(null);
  loadDeployment = vi.spyOn(DeploymentConfigurationService.prototype, 'initialize').mockResolvedValue({});
  vi.spyOn(PwaService.prototype, 'initialize').mockResolvedValue();
  vi.spyOn(ADAPTER_MODE_LOADERS, 'http');
  vi.spyOn(ADAPTER_MODE_LOADERS, 'local');
});
afterEach(() => {
  services?.destroy();
  services = undefined;
  ROUTE_CONFIG.entries = originalRoutes;
  localStorage.clear();
  document.head.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('prepares the anonymous HTTP entry adapter alone and includes the workspace only after login preparation', async () => {
  services = await initialize();
  expect(ADAPTER_MODE_LOADERS.http).not.toHaveBeenCalled();
  expect(ADAPTER_MODE_LOADERS.local).not.toHaveBeenCalled();
  expect(services.http.get).toBeTypeOf('function');
  await services.prepareWorkspace();
  expect(ADAPTER_MODE_LOADERS.http).toHaveBeenCalledOnce();
});

it.each(['demo', 'authenticated'])('loads the workspace adapters before restoring a retained %s account', async kind => {
  localStorage.setItem(options.storagePrefix + '.http.session.v1', JSON.stringify({ kind, userId: 'member' }));
  services = await initialize();
  expect(ADAPTER_MODE_LOADERS.http).toHaveBeenCalledOnce();
  expect(ADAPTER_MODE_LOADERS.http.mock.invocationCallOrder[0]).toBeLessThan(restoreSession.mock.invocationCallOrder[0]);
  expect(ADAPTER_MODE_LOADERS.local).not.toHaveBeenCalled();
});

it('honours an explicit local route on public HTTP entry while keeping the HTTP workspace lazy', async () => {
  ROUTE_CONFIG.entries.push({ routePrefix: '/auth/demo-users', mode: 'local' });
  services = await initialize();
  expect(ADAPTER_MODE_LOADERS.local).toHaveBeenCalledOnce();
  expect(ADAPTER_MODE_LOADERS.http).not.toHaveBeenCalled();
});

it('prepares the full HTTP workspace for direct navigation without a retained session', async () => {
  history.replaceState(null, '', '/home?page=chat');
  services = await initialize();
  expect(ADAPTER_MODE_LOADERS.http).toHaveBeenCalledOnce();
  expect(ADAPTER_MODE_LOADERS.local).not.toHaveBeenCalled();
});

it.each([true, false])('uses a standalone adapter with the configured HTTP route override set to %s', async remote => {
  environment.activitiesDataSource = 'local';
  if (remote) ROUTE_CONFIG.entries.push({ routePrefix: '/auth/me', http: true });
  services = await initialize();
  expect(ADAPTER_MODE_LOADERS.local).toHaveBeenCalledOnce();
  expect(ADAPTER_MODE_LOADERS.http).toHaveBeenCalledTimes(remote ? 1 : 0);
});

it('waits for translations and session restoration but does not block public startup on delayed branding', async () => {
  const restoring = Promise.withResolvers();
  const translating = Promise.withResolvers();
  const branding = Promise.withResolvers();
  restoreSession.mockReturnValue(restoring.promise);
  loadTranslations.mockReturnValue(translating.promise);
  loadDeployment.mockReturnValue(branding.promise);
  const started = vi.fn();
  const startup = initialize().then(result => { services = result; started(); });
  await vi.waitFor(() => expect(loadDeployment).toHaveBeenCalledOnce());
  expect(loadTranslations).toHaveBeenCalledOnce();
  expect(restoreSession).toHaveBeenCalledOnce();
  translating.resolve();
  await Promise.resolve();
  expect(started).not.toHaveBeenCalled();
  restoring.resolve(null);
  await startup;
  expect(started).toHaveBeenCalledOnce();
  branding.resolve({});
});

it('reports a deployment failure independently of successful session and translation startup', async () => {
  const failure = new Error('branding unavailable');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  loadDeployment.mockRejectedValue(failure);
  services = await initialize();
  expect(log).toHaveBeenCalledWith(failure);
  expect(services.router.url).toBe('/entry');
});

it('hands unrecoverable configuration errors to the existing warmup UI and releases the pending state', async () => {
  const showFailure = vi.fn();
  vi.stubGlobal('__myscouteeWarmup', { showFailure });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<Application environment={{ activitiesDataSource: 'invalid' }}
      options={{ ...options, startupError: 'Startup unavailable' }}/>));
    expect(host.querySelector('progress')).not.toBeNull();
    await act(async () => {});
    expect(host.querySelector('[role=alert]').textContent).toBe('Startup unavailable');
    expect(host.querySelector('progress')).toBeNull();
    expect(showFailure).toHaveBeenCalledWith('Startup unavailable', expect.any(String), expect.objectContaining({ message: 'Invalid data source' }));
    expect(restoreSession).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); }
});

it('skips startup when detached before initialization and uses the default message if no custom error is supplied', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const showFailure = vi.fn();
  vi.stubGlobal('__myscouteeWarmup', { showFailure });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    act(() => root.render(<Application environment={environment} options={options}/>));
    act(() => root.render(null));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(restoreSession).not.toHaveBeenCalled();
    await act(async () => root.render(<Application environment={environment} options={{}}/>));
    expect(host.querySelector('[role=alert]').textContent).toBe('Unable to start');
    expect(showFailure).toHaveBeenCalledExactlyOnceWith('Unable to start', expect.any(String),
      expect.objectContaining({ message: 'Missing storagePrefix' }));
  } finally { act(() => root.unmount()); }
});

it.each(['success', 'failure'])('releases late startup results without showing a stale screen after unmount (%s)', async outcome => {
  const platform = await import('./runtime/platform');
  // The failover adapter opens a persistent EventSource, which jsdom does not provide.
  const failover = await import('@shared/core/common/demo-failover');
  vi.spyOn(failover, 'startDemoFailover').mockImplementation(() => {});
  const pending = Promise.withResolvers();
  const init = vi.spyOn(platform, 'initialize').mockReturnValueOnce(pending.promise);
  const destroy = vi.fn();
  const showFailure = vi.fn();
  vi.stubGlobal('__myscouteeWarmup', { showFailure });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Application environment={environment} options={options}/>));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(init).toHaveBeenCalledOnce();
    expect(host.querySelector('progress')).not.toBeNull();
    act(() => root.render(null));
    await act(async () => {
      if (outcome === 'success') pending.resolve({ destroy });
      else pending.reject(new Error('abandoned'));
    });
    expect(destroy).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
    expect(showFailure).not.toHaveBeenCalled();
    expect(host.childNodes).toHaveLength(0);
  } finally { act(() => root.unmount()); }
});

it('releases the service scope when restoring the session fails and preserves the original error', async () => {
  const destroy = vi.spyOn(Injector.prototype, 'destroy');
  const failure = new Error('restore failed');
  restoreSession.mockRejectedValueOnce(failure);
  await expect(initialize()).rejects.toBe(failure);
  expect(destroy).toHaveBeenCalledOnce();
  expect(PwaService.prototype.initialize).not.toHaveBeenCalled();
});

it('preloads local adapters on demand without replacing the selected host mode', async () => {
  const [bootstrap] = await application.preloadDemo();
  expect(bootstrap.SeedDemoBootstrapService).toBeTypeOf('function');
  expect(ADAPTER_MODE_LOADERS.local).toHaveBeenCalledOnce();
  expect(environment.activitiesDataSource).toBe('http');
});

it('uses the active host for route selection and loads help for the current guide in the UI language', async () => {
  services = await initialize();
  const route = vi.spyOn(services.users, 'isLocalRouteEnabled').mockReturnValue(true);
  expect(services.isLocalRouteEnabled('/activities/chats')).toBe(true);
  expect(route).toHaveBeenCalledWith('/activities/chats');
  const load = vi.spyOn(services.help, 'loadExplanationState').mockResolvedValue({ activeRevision: null, guideFields: [] });
  const release = services.guide.registerContext('home');
  try {
    services.guide.openCurrent();
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith('home', services.i18n.currentLanguage()));
  } finally { release(); }
});

it.each(['local', 'http'])('seeds the selected fallback account exclusively through the local adapter (mode=%s)', async mode => {
  const failover = await import('@shared/core/common/demo-failover');
  const { SeedDemoBootstrapService } = await import('@shared/core/local/seed/services/platform/demo-bootstrap.service');
  const seed = vi.spyOn(SeedDemoBootstrapService.prototype, 'ensureUserReady').mockResolvedValue();
  environment.activitiesDataSource = mode;
  if (mode === 'local') vi.spyOn(failover, 'demoFailoverLocalUser').mockReturnValue('paired-account');
  services = await initialize();
  if (mode === 'local') {
    expect(seed).toHaveBeenCalledExactlyOnceWith('paired-account', 'member', undefined);
  } else {
    await services.seedDemo('member', 'remote-account');
    expect(seed).not.toHaveBeenCalled();
  }
});
