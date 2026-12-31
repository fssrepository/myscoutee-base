// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configure } from './runtime/options.js';
import { signal } from './runtime/reactive.js';

const environment = { activitiesDataSource: 'http', apiBaseUrl: '/api', firebaseLoginEnabled: false, firebaseMessagingEnabled: false };
const options = { storagePrefix: 'react-entry', productName: 'Entry' };
configure(environment, options);
const { createServices } = await import('./runtime/platform');
const { Entry } = await import('./Entry');
const { recordEntry, acceptedEntry } = await import('./Documents');
const policy = { id: 'privacy', version: 3, summary: 'Policy', sections: [
  { id: 'basic', title: 'Required', contentHtml: '<p>Terms</p>' },
  { id: 'location', title: 'Location', optional: true, contentHtml: '<p>Share</p>' }
] };
const login = '[data-guide-field="entry-login"]';
const explore = '[data-guide-item="explore"]';
const accept = '[data-guide-field="entry-privacy-accept"]';
const account = '[data-user-id="demo"]';
let host, root, runtime, services, onLogin;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  history.replaceState(null, '', '/entry');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  runtime = createServices();
  localStorage.setItem(runtime.keys.explanationGuideIntroductionSeen, 'true');
  runtime.privacy.applyState({ activeRevision: policy, revisions: [policy], auditTrail: [], availableLanguages: [], guideFields: [] });
  onLogin = vi.fn();
  services = {
    keys: runtime.keys, privacy: runtime.privacy, deployment: runtime.deployment, landingGuide: runtime.landingGuide,
    pwa: { appVersionLabel: signal('1.0') }, runtime: { isOnline: signal(true) },
    firebase: { ensureFirebaseRuntime: vi.fn(async () => {}) },
    prepareWorkspace: vi.fn(async () => {}), seedDemo: vi.fn(async () => {}),
    session: {
      authMode: 'selector', authNotice: signal(''), cancelFirebaseAccountLink: vi.fn(),
      startAuthSession: vi.fn(async () => ({ kind: 'authenticated' })),
      startDemoSession: vi.fn(id => ({ kind: 'demo', userId: id })),
      startTrackedDemoSession: vi.fn(async id => ({ kind: 'demo', userId: id }))
    },
    users: {
      localModeEnabled: false, prepareDemoUserSession: vi.fn(async () => {}),
      loadAvailableDemoUsers: vi.fn(async mode => [{ id: 'demo', name: 'Demo ' + mode, initials: 'D' }])
    }
  };
});
afterEach(() => {
  act(() => root.unmount());
  runtime.destroy();
  host.remove();
  history.replaceState(null, '', '/');
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (route = '/entry') => act(async () => root.render(<Entry
  {...{ services, options, environment, onLogin, route }} t={key => key}/>));
const click = selector => act(async () => host.querySelector(selector).click());
const edit = (name, value) => act(() => {
  const field = host.querySelector('input[name="' + name + '"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

it.each([login, explore])('joins an in-flight policy load before opening the entry flow through %s', async action => {
  const pending = Promise.withResolvers();
  const prepare = vi.spyOn(services.privacy, 'prepareOpen').mockReturnValue(pending.promise);
  await render();
  expect(host.querySelector(action).disabled).toBe(false);
  await click(action);
  expect(prepare).toHaveBeenCalledOnce();
  expect(host.querySelector(login).disabled).toBe(true);
  expect(host.querySelector(accept)).toBeNull();
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
  await act(async () => pending.resolve(policy));
  expect(host.querySelector(accept).disabled).toBe(false);
  expect(services.seedDemo).not.toHaveBeenCalled();
  await click(accept);
  expect(acceptedEntry(services, policy)).toBe(true);
  expect(services.prepareWorkspace).toHaveBeenCalledOnce();
  expect(services.users.loadAvailableDemoUsers).toHaveBeenCalledExactlyOnceWith('member');
  expect(host.querySelector(account)).not.toBeNull();
});

it('keeps entry gated after privacy load failure and retries the current policy on the next click', async () => {
  const pending = Promise.withResolvers();
  vi.spyOn(services.privacy, 'prepareOpen').mockReturnValueOnce(pending.promise);
  await render();
  await click(login);
  await act(async () => pending.reject(new Error('offline')));
  expect(host.querySelector('[role=alert]').textContent).toBe('Privacy content is not available right now.');
  expect(host.querySelector(accept)).toBeNull();
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
  await click(login);
  expect(host.querySelector(accept)).not.toBeNull();
  expect(host.querySelector('[role=alert]')).toBeNull();
});

it('discards unsaved optional choices if the policy changes and records only explicit consent actions', async () => {
  await render();
  await click(login);
  const optional = '.base-document [aria-pressed]';
  await click(optional);
  expect(host.querySelector(optional).getAttribute('aria-pressed')).toBe('true');
  const next = { ...policy, version: 4 };
  act(() => services.privacy.applyState({ activeRevision: next, revisions: [next], auditTrail: [], availableLanguages: [], guideFields: [] }));
  expect(host.querySelector(optional).getAttribute('aria-pressed')).toBe('false');
  await click('.ui-popup__close');
  expect(localStorage.getItem(services.keys.entryConsentAudit)).toBeNull();
  await click(login);
  await click('.ui-popup__body > .actions button:first-child');
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
  await click(explore);
  await click(accept);
  expect(acceptedEntry(services, policy)).toBe(false);
  expect(acceptedEntry(services, next)).toBe(true);
  expect(services.privacy.loadEntryOptionalApprovals(next).size).toBe(0);
  expect(JSON.parse(localStorage.getItem(services.keys.entryConsentAudit))).toMatchObject([
    { version: 'privacy:privacy:v4', action: 'rejected' }, { version: 'privacy:privacy:v4', action: 'accepted' }
  ]);
});

it('does not continue when browser storage rejects optional approvals and lets the visitor retry', async () => {
  vi.spyOn(services.privacy, 'saveEntryOptionalApprovals').mockImplementationOnce(() => { throw new Error('full'); });
  await render();
  await click(login);
  await click('.base-document [aria-pressed]');
  await click(accept);
  expect(host.querySelector('[role=alert]').textContent).toBe('Privacy choices could not be saved.');
  expect(acceptedEntry(services, policy)).toBe(false);
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
  await click(accept);
  expect([...services.privacy.loadEntryOptionalApprovals(policy)]).toEqual(['location']);
});

it.each([true, false])('keeps the existing selector and retries session initialization through the correct adapter (local=%s)', async local => {
  services.users.localModeEnabled = local;
  const start = local ? services.session.startDemoSession : services.session.startTrackedDemoSession;
  start.mockImplementationOnce(() => { throw new Error('Unavailable'); });
  recordEntry(services, policy, true, []);
  await render();
  await click(explore);
  await click(account);
  expect(onLogin).not.toHaveBeenCalled();
  expect(host.querySelector('[role=alert]').textContent).toBe('entry.user.open.error');
  expect(host.querySelector(account).disabled).toBe(false);
  await click(account);
  expect(start).toHaveBeenCalledTimes(2);
  expect(onLogin).toHaveBeenCalledOnce();
  expect(services.users.loadAvailableDemoUsers).toHaveBeenCalledOnce();
  if (local) {
    expect(services.seedDemo).toHaveBeenLastCalledWith('member', 'demo', expect.any(Function));
    expect(services.users.prepareDemoUserSession).not.toHaveBeenCalled();
  } else {
    expect(services.users.prepareDemoUserSession).toHaveBeenCalledWith('demo', expect.any(Function));
    expect(services.session.startDemoSession).not.toHaveBeenCalled();
  }
});

it('limits local operator entry to operator accounts even when Firebase is unconfigured', async () => {
  services.users.localModeEnabled = true;
  recordEntry(services, policy, true, []);
  await render('/entry?redirect=%2Foperator%3Fpage%3Dupdates');
  await click(login);
  expect(services.users.loadAvailableDemoUsers).toHaveBeenCalledExactlyOnceWith('operator');
  expect(host.querySelector('[data-guide-surface="landing.demo"] .actions')).toBeNull();
  await click(account);
  expect(services.seedDemo).toHaveBeenLastCalledWith('operator', 'demo', expect.any(Function));
  expect(onLogin).toHaveBeenCalledOnce();
});

it('allows installed operator sign-in before Firebase setup and uses the selected provider', async () => {
  recordEntry(services, policy, true, []);
  await render('/entry?redirect=%2Foperator');
  await click(login);
  const providers = host.querySelectorAll('[data-guide-field=providers] button');
  expect(providers[1].disabled).toBe(true);
  expect(services.users.loadAvailableDemoUsers).not.toHaveBeenCalled();
  await act(async () => providers[0].click());
  expect(services.session.startAuthSession).toHaveBeenCalledExactlyOnceWith({ provider: 'google' });
  expect(onLogin).toHaveBeenCalledOnce();
});

it('retains password strength through confirmation and visibility changes, then submits validated registration', async () => {
  services.session.authMode = 'firebase';
  recordEntry(services, policy, true, []);
  await render();
  await click(login);
  await click('[data-guide-field=providers] button:last-of-type');
  await click('[data-guide-field=account-mode] button:last-child');
  edit('email', 'member@example.org');
  edit('password', 'a1B!5678');
  expect(host.querySelector('meter').value).toBe(4);
  edit('confirmation', 'mismatch');
  await click('[data-guide-field=submit]');
  expect(host.querySelector('[role=alert]').textContent).toBe('firebase.auth.error.password.mismatch');
  expect(services.session.startAuthSession).not.toHaveBeenCalled();
  await click('form .actions:not([data-guide-field]) button');
  expect(host.querySelector('[name=password]').type).toBe('text');
  expect(host.querySelector('[name=confirmation]').type).toBe('password');
  edit('confirmation', 'a1B!5678');
  expect(host.querySelector('meter').value).toBe(4);
  expect(host.querySelectorAll('[data-guide-field=password-rules] [data-met=true]')).toHaveLength(5);
  await click('[data-guide-field=submit]');
  expect(services.session.startAuthSession).toHaveBeenCalledExactlyOnceWith({
    provider: 'email', emailMode: 'create', email: 'member@example.org', password: 'a1B!5678'
  });
  expect(onLogin).toHaveBeenCalledOnce();
});

function renderSelector(request) {
  return act(async () => root.render(<Entry {...{ services, environment, onLogin }}
    options={{ ...options, demoSelector: request }} route="/entry" t={key => key}/>));
}

it.each([true, false])('opens the requested demo user only after consent (local=%s)', async local => {
  services.users.localModeEnabled = local;
  const start = local ? services.session.startDemoSession : services.session.startTrackedDemoSession;
  await renderSelector({ mode: 'member', autoSelectUserId: ' demo ' });
  await click(explore);
  expect(start).not.toHaveBeenCalled();
  await click(accept);
  expect(start).toHaveBeenCalledExactlyOnceWith('demo');
  expect(onLogin).toHaveBeenCalledOnce();
  expect(services.users.loadAvailableDemoUsers).toHaveBeenCalledExactlyOnceWith('member');
  if (local) expect(services.seedDemo).toHaveBeenCalledWith('union', undefined, expect.any(Function));
});

it('offers a retry instead of picking another demo user if the requested account is missing', async () => {
  recordEntry(services, policy, true, []);
  services.users.loadAvailableDemoUsers.mockResolvedValueOnce([{ id: 'other', name: 'Other' }]);
  await renderSelector({ mode: 'member', autoSelectUserId: 'demo' });
  await click(explore);
  expect(host.querySelector('[role=alert]').textContent).toBe('demo.session.open.error');
  expect(services.session.startTrackedDemoSession).not.toHaveBeenCalled();
  await click('[role=alert] + button');
  expect(services.session.startTrackedDemoSession).toHaveBeenCalledExactlyOnceWith('demo');
});

it('cancels the pending automatic choice on close', async () => {
  const pending = Promise.withResolvers();
  recordEntry(services, policy, true, []);
  services.users.loadAvailableDemoUsers.mockReturnValueOnce(pending.promise);
  const onClose = vi.fn();
  await renderSelector({ mode: 'member', autoSelectUserId: 'demo', onClose });
  await click(explore);
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })));
  await act(async () => pending.resolve([{ id: 'demo', name: 'Demo' }]));
  expect(onClose).toHaveBeenCalledOnce();
  expect(services.session.startTrackedDemoSession).not.toHaveBeenCalled();
});

it('keeps auto selection scoped to the requested role and discards a late result on role change', async () => {
  const pending = Promise.withResolvers();
  recordEntry(services, policy, true, []);
  services.users.loadAvailableDemoUsers.mockReturnValueOnce(pending.promise);
  await renderSelector({ mode: 'member', autoSelectUserId: 'demo' });
  await click(explore);
  await click('[data-guide-surface="landing.demo"] .actions button:nth-child(2)');
  await act(async () => pending.resolve([{ id: 'demo', name: 'Old' }]));
  expect(host.querySelector(account).textContent).toContain('Demo admin');
  expect(services.session.startTrackedDemoSession).not.toHaveBeenCalled();
});

it('respects host-provided rows, profile creation, role restrictions and filter settings', async () => {
  recordEntry(services, policy, true, []);
  const onNewProfile = vi.fn(async () => true);
  await renderSelector({
    mode: 'member', selectableModes: ['member', 'member'], onNewProfile, title: 'Choose a person', subtitle: 'Team',
    users: [{id:'demo', name:'Demo'}, {id:'other', name:'Other'}], acceptsUser: user => user.id === 'demo'
  });
  await click(explore);
  expect(services.users.loadAvailableDemoUsers).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Choose a person');
  expect(host.querySelector(account)).not.toBeNull();
  expect(host.querySelector('[data-user-id="other"]')).toBeNull();
  expect(host.querySelector('[data-guide-surface="landing.demo"] .actions')).toBeNull();
  await click('[data-guide-surface="landing.demo"] > button');
  expect(onNewProfile).toHaveBeenCalledOnce();
});

it('ignores a selector for another role and never treats query parameters as automatic entry', async () => {
  recordEntry(services, policy, true, []);
  await act(async () => root.render(<Entry {...{ services, environment, onLogin }}
    options={{ ...options, demoSelector: { mode: 'operator', autoSelectUserId: 'demo' } }}
    route="/entry?autoSelectUserId=demo" t={key => key}/>));
  await click(explore);
  expect(host.querySelector(account)).not.toBeNull();
  expect(services.session.startTrackedDemoSession).not.toHaveBeenCalled();
});

it('retries demo discovery, filters empty profiles and discards results for a previously selected role', async () => {
  recordEntry(services, policy, true, []);
  const previous = Promise.withResolvers();
  services.users.loadAvailableDemoUsers.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([{ id: 'hidden', name: '   ' }])
    .mockReturnValueOnce(previous.promise)
    .mockResolvedValueOnce([
      { id: 'blocked', name: 'Blocked', status: ' b ', locationRequired: true },
      { id: 'missing', name: 'Missing location', locationRequired: true }
    ]);
  await render();
  await click(explore);
  const surface = '[data-guide-surface="landing.demo"]';
  expect(host.querySelector('[role=alert]').textContent).toBe('demo.selector.unavailable.title');
  await click(surface + ' [role=alert] + button');
  expect(host.textContent).toContain('demo.selector.empty.description');
  await click(surface + ' .actions button:nth-child(2)');
  expect(host.querySelector(surface + ' [aria-busy=true]')).not.toBeNull();
  await click(surface + ' .actions button:first-child');
  await act(async () => previous.reject(new Error('obsolete')));
  expect(host.querySelector('[role=alert]')).toBeNull();
  const blocked = host.querySelector('[data-user-id="blocked"]');
  expect(blocked.textContent).toContain('demo.selector.status.blocked');
  expect(blocked.textContent).not.toContain('demo.selector.status.location');
  expect(host.querySelector('[data-user-id="missing"]').textContent).toContain('demo.selector.status.location');
  expect(services.users.loadAvailableDemoUsers.mock.calls.map(([mode]) => mode)).toEqual(['member', 'member', 'admin', 'member']);
});

it.each(['', 'account.not.available'])('keeps the selector open after session refusal with notice %s', async notice => {
  recordEntry(services, policy, true, []);
  services.session.startTrackedDemoSession.mockImplementationOnce(async () => {
    services.session.authNotice.set(notice);
    return null;
  });
  await render();
  await click(explore);
  await click(account);
  expect(host.querySelector('[role=alert]').textContent).toBe(notice || 'demo.session.open.error');
  expect(onLogin).not.toHaveBeenCalled();
  await click('.ui-popup__close');
  expect(services.session.cancelFirebaseAccountLink).toHaveBeenCalledOnce();
  expect(host.querySelector(account)).toBeNull();
});

it('recovers Firebase availability on login, rejects weak new passwords and clears credentials on returning to providers', async () => {
  recordEntry(services, policy, true, []);
  services.session.authMode = 'firebase';
  services.session.setFirebaseRuntimeAvailable = vi.fn();
  services.firebase.ensureFirebaseRuntime.mockRejectedValueOnce(new Error('temporary'));
  const config = { ...environment, firebaseLoginEnabled: true };
  await act(async () => root.render(<Entry {...{ services, onLogin }} route="/entry" options={{}}
    environment={config} message="Authentication required" t={key => key}/>));
  expect(services.session.setFirebaseRuntimeAvailable).toHaveBeenCalledWith(false);
  expect(host.querySelector('h1').textContent).toBe(document.title);
  expect(host.querySelector('[role=alert]').textContent).toBe('Authentication required');
  await click(login);
  expect(services.firebase.ensureFirebaseRuntime).toHaveBeenCalledTimes(2);
  const email = '[data-guide-field=providers] button:last-of-type';
  await click(email);
  edit('email', 'member@example.org');
  edit('password', 'abc');
  await click('[data-guide-field=submit]');
  expect(host.textContent).toContain('firebase.auth.error.password.minimum');
  await click('[data-guide-field=account-mode] button:last-child');
  edit('confirmation', 'abc');
  await click('[data-guide-field=submit]');
  expect(host.textContent).toContain('firebase.auth.error.password.rules');
  await click('[data-guide-field=account-mode] button:first-child');
  await click('[data-guide-field=account-mode] button:last-child');
  expect(host.querySelector('[name=confirmation]').value).toBe('');
  await click('form > button:first-child');
  await click(email);
  expect(host.querySelector('[name=password]').value).toBe('');
  expect(host.querySelector('[name=email]').value).toBe('');
  edit('email', 'member@example.org');
  edit('password', 'existing');
  services.session.startAuthSession.mockResolvedValueOnce(null);
  await click('[data-guide-field=submit]');
  expect(services.session.startAuthSession).toHaveBeenCalledExactlyOnceWith({
    provider: 'email', emailMode: 'sign-in', email: 'member@example.org', password: 'existing'
  });
  expect(onLogin).not.toHaveBeenCalled();
  expect(host.querySelector('[data-guide-field=submit]').disabled).toBe(false);
  await click('[data-guide-field=submit]');
  expect(onLogin).toHaveBeenCalledOnce();
});

it('prioritizes a deleted demo account over incomplete location data and uses the system avatar fallback', async () => {
  recordEntry(services, policy, true, []);
  services.users.loadAvailableDemoUsers.mockResolvedValueOnce([
    { id: 'demo', name: 'System', gender: 'system', status: ' d ', locationRequired: true }
  ]);
  await render();
  await click(explore);
  const card = host.querySelector(account);
  expect(card.textContent).toContain('demo.selector.status.deleted');
  expect(card.textContent).not.toContain('demo.selector.status.location');
  expect(card.querySelector('.avatar').textContent).toBe('auto_awesome');
});

it('guards an in-flight sign-in against repeated form submissions and dismissal', async () => {
  const pending = Promise.withResolvers();
  services.session.authMode = 'firebase';
  services.session.startAuthSession.mockReturnValueOnce(pending.promise);
  recordEntry(services, policy, true, []);
  await render();
  await click(login);
  await click('[data-guide-field=providers] button:last-of-type');
  edit('email', 'member@example.org');
  edit('password', 'existing');
  await click('[data-guide-field=submit]');
  const form = host.querySelector('form');
  expect(form.querySelector('button[type=submit]').disabled).toBe(true);
  await act(async () => {
    form.querySelector('button[type=submit]').click();
    // A native submit can still be requested while the email input is disabled.
    form.requestSubmit();
    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
  });
  expect(services.session.startAuthSession).toHaveBeenCalledOnce();
  expect(services.session.cancelFirebaseAccountLink).not.toHaveBeenCalled();
  expect(onLogin).not.toHaveBeenCalled();
  await act(async () => pending.resolve({ kind: 'authenticated' }));
  expect(onLogin).toHaveBeenCalledOnce();
});

it('keeps the compact notice behind the document and accepts all without starting a cancelled login', async () => {
  const guide = vi.spyOn(services.landingGuide, 'beginVisit');
  await render();
  const notice = host.querySelector('.entry-consent');
  expect(notice.textContent).toContain('v3');
  expect(notice.textContent).toContain('privacy.document.title');
  expect(guide).not.toHaveBeenCalled();
  await click(login);
  expect(notice.hasAttribute('inert')).toBe(true);
  await click('.ui-popup__close');
  expect(host.querySelector('.entry-consent')).toBe(notice);
  expect(notice.hasAttribute('inert')).toBe(false);
  await click('.entry-consent .primary');
  expect(acceptedEntry(services, policy)).toBe(true);
  expect([...services.privacy.loadEntryOptionalApprovals(policy)]).toEqual(['location']);
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
  expect(host.querySelector('.entry-consent')).toBeNull();
  expect(guide).toHaveBeenCalledOnce();
});

it('saves chosen sections from more options without starting a session', async () => {
  localStorage.setItem(services.keys.entryConsentAudit, 'null');
  await render();
  await click('.entry-consent button:first-child');
  await click('.base-document [aria-pressed]');
  await click(accept);
  expect(host.querySelector('.entry-consent, .base-document')).toBeNull();
  expect([...services.privacy.loadEntryOptionalApprovals(policy)]).toEqual(['location']);
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
  expect(onLogin).not.toHaveBeenCalled();
});

it.each([true, false])('prompts after the policy changes and remembers rejection of the new version (accepted=%s)', async accepted => {
  recordEntry(services, {...policy, version:2}, accepted, []);
  services.privacy.saveEntryOptionalApprovals(policy, ['location']);
  await render();
  expect(host.querySelector('.entry-consent').textContent).toContain('privacy.consent.updated');
  await click('.entry-consent button:nth-child(2)');
  expect(host.querySelector('.entry-consent')).toBeNull();
  expect([...services.privacy.loadEntryOptionalApprovals(policy)]).toEqual([]);
  expect(acceptedEntry(services, policy)).toBe(false);
  await act(async () => root.render(null));
  await render();
  expect(host.querySelector('.entry-consent')).toBeNull();
  await click(explore);
  expect(host.querySelector(accept)).toBeTruthy();
  expect(services.prepareWorkspace).not.toHaveBeenCalled();
});

it('respects disabled automatic consent without bypassing the login check', async () => {
  const flag = document.head.appendChild(document.createElement('script'));
  flag.type = 'application/json';
  flag.id = 'myscoutee-consent-auto';
  flag.textContent = '0';
  try {
    await render();
    expect(host.querySelector('.entry-consent')).toBeNull();
    await click(login);
    expect(host.querySelector(accept)).toBeTruthy();
    expect(services.prepareWorkspace).not.toHaveBeenCalled();
  } finally { flag.remove(); }
});
