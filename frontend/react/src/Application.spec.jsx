// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configure } from './runtime/options.js';

const environment = {
  activitiesDataSource: 'local', production: false, bootstrapOffsetInDays: 0,
  apiBaseUrl: '/api', serviceWorkerEnabled: false, firebaseLoginEnabled: false, firebaseMessagingEnabled: false
};
const options = {
  storagePrefix: 'base-react-spec', productName: 'Test application',
  packageVersion: '1.6.1', catalogVersion: '1.6.1', seedVersion: '1.6.1',
  tables: { articles: (value = { ids: [] }) => value },
  seed: vi.fn(async ({ db }) => {
    db.write(state => ({ ...state, articles: { ids: ['abc'] } }));
  })
};
configure(environment, options);
const { createServices, initialize } = await import('./runtime/platform');
const { Shell, activate, destination } = await import('./Shell');
const { recordEntry, acceptedEntry, DocumentPanel } = await import('./Documents');
const { emailValidation, entryStep, passwordState, Selector } = await import('./Entry');

let services;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async url => {
    if (url.pathname !== '/assets/i18n/en.json') throw new Error('Unexpected request ' + url);
    return Response.json({ lang: 'en', version: '1.6.1', messages: { 'landing.login': 'Sign in', explore: 'Explore' } });
  }));
  history.replaceState(null, '', '/');
  document.head.innerHTML = '<base href="/">';
  options.seed.mockClear();
  services = undefined;
});
afterEach(() => {
  services?.destroy();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('saves only changed and valid operator mail settings, including when switching providers or disabling delivery', async () => {
  const { canSaveEmail } = await import('./Operator');
  const current = {
    enabled: true, availableProviders: [{ id: 'mail' }, { id: 'other' }], providerId: 'mail',
    fromName: 'Alice', fromEmail: 'alice@example.org', credentialConfigured: true
  };
  const allowed = (fields, key = '') => canSaveEmail({ ...current, ...fields }, current, key);
  expect(allowed({ fromName: ' Alice ' })).toBe(false);
  expect(allowed({ enabled: false })).toBe(true);
  expect(allowed({ enabled: false, fromEmail: 'broken' })).toBe(false);
  expect(allowed({ providerId: 'unknown' }, 'key')).toBe(false);
  expect(allowed({ providerId: 'other', credentialConfigured: false })).toBe(false);
  expect(allowed({ providerId: 'other', credentialConfigured: false }, 'key')).toBe(true);
  expect(allowed({ fromName: 'x'.repeat(101) })).toBe(false);
  expect(allowed({}, 'a\nb')).toBe(false);
  expect(allowed({}, 'a'.repeat(4097))).toBe(false);
  expect(allowed({}, 'replacement')).toBe(true);
});

it('keeps post-login routes aligned with the actual role and retains member and MCP deep links', () => {
  expect(destination('/entry?redirect=%2Foperator', {})).toBe('/home');
  expect(destination('/entry?redirect=%2Fhome%3Fpage%3Dchat', {})).toBe('/home?page=chat');
  expect(destination('/entry?redirect=https%3A%2F%2Fexternal.example', { admin: true })).toBe('/admin');
  expect(destination('/mcp/authorize?client_id=client', { operator: true })).toBe('/mcp/authorize?client_id=client');
  expect(destination('/admin', { admin: true, operator: true })).toBe('/operator');
  const oauth = '/mcp/authorize?client_id=client&state=return%20%26%20role';
  expect(destination('/entry?redirect=' + encodeURIComponent(oauth), { operator: true })).toBe(oauth);
});

it('allows an installed operator to sign in before Firebase setup while keeping Explore in demo mode', () => {
  expect(entryStep('operator', false, 'selector')).toBe('login');
  expect(entryStep('operator', true, 'selector')).toBe('selector');
  expect(entryStep('login', false, 'selector')).toBe('selector');
  expect(entryStep('login', false, 'firebase')).toBe('login');
  expect(entryStep('explore', false, 'firebase')).toBe('selector');
});

it('requires a valid email and preserves distinct login and Unicode registration rules', () => {
  expect(emailValidation('broken', 'secret')).toBe('firebase.auth.error.email.invalid');
  expect(emailValidation('te@example.org', 'secret')).toBe('');
  expect(emailValidation('te@example.org', 'Árvízí1ő', 'Árvízíző')).toBe('firebase.auth.error.password.mismatch');
  expect(emailValidation('te@example.org', 'Árvízí1ő', 'Árvízí1ő')).toBe('');
  expect(passwordState('Ééééééé1')).toMatchObject({ valid: true, letter: true, symbol: false, level: 3 });
  expect(passwordState('a1B!5678')).toMatchObject({ valid: true, symbol: true, level: 4 });
});

it('falls back to initials when a profile image fails and retries a changed URL', async () => {
  const { Avatar } = await import('./Avatar');
  const host = document.createElement('div');
  const root = createRoot(host);
  const avatar = { name: 'Alex Morgan', initials: 'AM' };
  try {
    act(() => root.render(<Avatar avatar={avatar} src="missing.webp"/>));
    act(() => host.querySelector('img').dispatchEvent(new Event('error')));
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toBe('AM');
    act(() => root.render(<Avatar avatar={avatar} src="updated.webp"/>));
    expect(host.querySelector('img').getAttribute('src')).toBe('updated.webp');
  } finally {
    act(() => root.unmount());
  }
});

it('resolves deployment contacts, displays seeded help images and only saves changed optional approvals', async () => {
  services = createServices();
  services.session.startDemoSession('member');
  vi.spyOn(services.users, 'peekCurrentUser').mockReturnValue({ id: 'member' });
  services.deployment.applyPrivacyContact({
    configured: true, dataControllerName: 'Demo & Co', privacyContactEmail: 'info@example.org'
  });
  const revision = { id: 'policy', version: 3, summary: 'Policy', sections: [
    { id: 'legal', title: 'Required', contentHtml: '{{deployment.privacy.contactDetails}}<script>bad()</script>' },
    { id: 'extra', title: 'Optional', optional: true,
      contentHtml: '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==#lazy-src=help-seeded-image%3Aen%2Fhome%2Fsample">' }
  ] };
  const consent = { revisionId: revision.id, revisionVersion: revision.version, approvedOptionalSectionIds: ['retired'] };
  vi.spyOn(services.privacy, 'loadConsent').mockResolvedValue(consent);
  const save = vi.spyOn(services.privacy, 'saveConsent').mockResolvedValue(consent);
  const close = vi.fn();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<DocumentPanel services={services} kind="privacy" user={{ id: 'member' }}
      initial={revision} t={key => key} close={close}/>));
    expect(host.textContent).toContain('Demo & Co');
    expect(host.querySelector('a').getAttribute('href')).toBe('mailto:info@example.org');
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('.primary')).toBeNull();
    expect(host.querySelectorAll('button[aria-pressed]')).toHaveLength(1);
    act(() => host.querySelectorAll('[aria-expanded]')[1].click());
    expect(host.querySelector('img').getAttribute('src')).toBe('assets/help-center/explanations/en/home/sample.svg');
    act(() => host.querySelector('button[aria-pressed]').click());
    await act(async () => host.querySelector('.primary').click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ approvedOptionalSectionIds: ['extra'] }));
    expect(close).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it('rejects blocked and expired accounts before loading consent and discards a superseded session', async () => {
  const users = { peekCurrentUser: vi.fn() };
  const session = { identity: vi.fn(() => 'original'), ensureSession: async () => ({ kind: 'demo' }) };
  const app = { users, session, seedDemo: vi.fn() };
  users.peekCurrentUser.mockReturnValueOnce({ profileStatus: 'blocked' });
  await expect(activate(app, 'original')).rejects.toThrow('This account is not active.');
  users.peekCurrentUser.mockReturnValueOnce({ profileStatus: 'deleted', deletedAtIso: '2019-01-01' });
  await expect(activate(app, 'original')).rejects.toThrow('This account can no longer be reactivated.');
  users.peekCurrentUser.mockReturnValueOnce({ profileStatus: 'deleted', deletedAtIso: new Date().toISOString() });
  await expect(activate(app, 'original')).resolves.toHaveProperty('deleted');
  app.seedDemo.mockImplementation(() => session.identity.mockReturnValue('replacement'));
  await expect(activate(app, 'original')).resolves.toBeNull();
  expect(users.peekCurrentUser).toHaveBeenCalledTimes(3);
});

it('seeds the consuming application once, restores consent and opens a real registered member page', async () => {
  services = await initialize();
  expect(services.i18n.translate('landing.login')).toBe('Sign in');
  const revision = await services.privacy.prepareOpen();
  expect(revision).toBeTruthy();
  recordEntry(services, revision, true, ['unknown']);
  expect(acceptedEntry(services, revision)).toBe(true);
  expect(acceptedEntry(services, { ...revision, version: revision.version + 1 })).toBe(false);
  await Promise.all([services.seedDemo(), services.seedDemo()]);
  expect(options.seed).toHaveBeenCalledOnce();
  expect(services.db.read().articles).toEqual({ ids: ['abc'] });
  const [member] = await services.users.loadAvailableDemoUsers('member');
  services.session.startDemoSession(member.id);
  const state = await activate(services, services.session.identity());
  expect(state).toMatchObject({ user: { id: member.id }, required: null });
  const saved = await services.privacy.loadConsent(member.id, revision.id, revision.version);
  expect(saved.approvedOptionalSectionIds).toEqual([]);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const page = { menu: { id: 'articles', label: 'Articles' },
    popup: (params, open) => ({
      title: 'Articles by ' + params.view,
      headerActions: [{ id: 'daily', icon: 'today', ariaLabel: 'Daily' }],
      onAction: () => open('articles', { view: 'day' })
    }),
    component: ({ user, params, services }) => <p>{user.name} {params.view} {services.db.read().articles.ids[0]}</p> };
  try {
    await services.router.navigateByUrl('/home?page=articles&view=week');
    await act(async () => {
      root.render(<Shell services={services} environment={environment}
        options={{ ...options, loadMemberPages: async () => [page] }}/>);
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.textContent).toContain(member.name + ' week abc');
    expect(host.textContent).toContain('Articles by week');
    await act(async () => host.querySelector('button[aria-label="Daily"]').click());
    expect(host.textContent).toContain('Articles by day');
    expect(host.textContent).toContain(member.name + ' day abc');
    await act(async () => services.router.navigateByUrl('/operator?page=configuration'));
    expect(services.router.url).toBe('/home');
    const accountButton = host.querySelector('.base-account');
    await act(async () => accountButton.click());
    expect(host.querySelector('[data-ui="app-header-card"]')).toBeTruthy();
    await act(async () => services.router.navigateByUrl('/home?page=setup'));
    expect(host.querySelector('[data-guide-field="privacy"]')).toBeTruthy();
    await act(async () => host.querySelector('[data-guide-field="privacy"]').click());
    expect(services.router.url).toBe('/home?page=privacy');
    expect(fetch.mock.calls.every(([url]) => url.pathname.startsWith('/assets/'))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('hydrates the operator configuration through shared local adapters and clears credential drafts', async () => {
  services = await initialize();
  await services.seedDemo();
  const [operator] = await services.users.loadAvailableDemoUsers('operator');
  services.session.startDemoSession(operator.id);
  expect((await activate(services, services.session.identity())).user.operator).toBe(true);
  const controls = await services.operatorControls();
  const configuration = await services.operator.loadConfiguration();
  expect(configuration.branding.productName).toBeTruthy();
  expect(controls.configurationBrandingActionItems()[0].id).toBe('operator-save-branding');
  services.operator.setConfigurationFirebase({ messagingCredential: 'test-value' });
  services.operator.clearConfigurationCredentialDrafts();
  expect(services.operator.configurationDraft().firebase.messagingCredential).toBe('');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    const { default: Operator } = await import('./Operator');
    await act(async () => root.render(<Operator services={services} t={key => key} panel="configuration"/>));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelectorAll('[data-ui="app-form-flow"]')).toHaveLength(2);
    expect(host.querySelector('[data-ui="app-link-input"]')).toBeTruthy();
    expect(host.textContent).not.toContain('test-value');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('applies session interceptors only to owned API requests and ignores responses for expired identities', async () => {
  services = createServices();
  services.session.startDemoSession('user');
  const sessionId = services.session.currentSessionId();
  fetch.mockResolvedValueOnce(Response.json({items: []}));
  await services.request('/showcase/cards', { pageSize: 10 });
  const [url, { headers }] = fetch.mock.calls[0];
  expect(url.pathname).toBe('/api/showcase/cards');
  expect(headers.get('X-Demo-User-Id')).toBe('user');
  expect(headers.get('X-App-Session-Id')).toBe(sessionId);
  fetch.mockResolvedValueOnce(Response.json({}));
  await services.http.get('https://outside.example/api/showcase/cards').toPromise();
  expect(fetch.mock.calls[1][1].headers.has('X-App-Session-Kind')).toBe(false);
  fetch.mockImplementationOnce(async () => {
    services.session.startDemoSession('replacement');
    return Response.json({}, { status: 401 });
  });
  await expect(services.request('/showcase/cards')).rejects.toMatchObject({ status: 401 });
  expect(services.session.activeUserId()).toBe('replacement');
  fetch.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  await expect(services.request('/showcase/cards')).rejects.toMatchObject({ status: 401 });
  expect(services.session.currentSession()).toBeNull();
});

it('shows only the highest-priority demo status and reports the selected account bootstrap progress', async () => {
  const demo = {
    seedDemo: async () => {},
    users: { loadAvailableDemoUsers: async () => [
      { id: 'alice', name: 'Alice', gender: 'woman', status: ' b ', locationRequired: true }
    ] }
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const onSelect = vi.fn((_id, _mode, progress) => progress({ percent: 45, label: 'demo.bootstrap.loading' }));
  const view = busy => <Selector services={demo} t={key => key} onSelect={onSelect} busy={busy} operator/>;
  try {
    await act(async () => root.render(view(false)));
    expect(host.textContent).toContain('demo.selector.status.blocked');
    expect(host.textContent).not.toContain('demo.selector.status.location');
    await act(async () => host.querySelector('[data-user-id="alice"]').click());
    await act(async () => root.render(view(true)));
    expect(onSelect).toHaveBeenCalledWith('alice', 'operator', expect.any(Function));
    expect(host.querySelector('progress').value).toBe(45);
    expect(host.textContent).toContain('Alice');
  } finally { act(() => root.unmount()); }
});

it('opens a protected admin link through entry consent and the local admin chooser', async () => {
  const { Application } = await import('./Application');
  const { APP_STORAGE_KEYS } = await import('@shared/core/common/storage-scope');
  localStorage.setItem(APP_STORAGE_KEYS.explanationGuideIntroductionSeen, 'true');
  history.replaceState(null, '', '/admin');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const click = async selector => {
    // Let each lazy import and IndexedDB callback settle inside React's act boundary.
    const deadline = Date.now() + 2000;
    while (!host.querySelector(selector) && Date.now() < deadline) {
      await act(async () => { await vi.dynamicImportSettled(); });
    }
    const element = host.querySelector(selector);
    expect(element, selector).toBeTruthy();
    await act(async () => element.click());
  };
  try {
    await act(async () => root.render(<Application environment={environment} options={options}/>));
    await click('[data-guide-field="entry-login"]');
    expect(location.pathname).toBe('/entry');
    expect(new URLSearchParams(location.search).get('redirect')).toBe('/admin');
    await click('[data-guide-field="entry-privacy-accept"]');
    await click('[data-guide-surface="landing.demo"] .actions button:nth-child(2)');
    await click('[data-guide-field="member-card"]');
    await click('.base-account');
    expect(location.pathname).toBe('/admin');
    expect(host.querySelector('[data-ui="app-header-card"]').textContent).toContain('ADMIN');
    expect(host.querySelector('[data-guide-field="navigation-profile"]')).toBeTruthy();
    expect(host.querySelector('[data-guide-field="chat"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
