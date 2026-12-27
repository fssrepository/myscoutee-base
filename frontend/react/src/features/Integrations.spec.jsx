// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_PROFILE } from '@shared/core/base/application-services';
import { SessionService } from '@shared/core/base/services/accounts/session.service';
import { IntegrationService } from '@shared/core/base/services/integrations/integration.service';
import { IntegrationSettingsStore } from '@shared/ui/context/stores/profile/integration-settings.store';
import { Injector, signal } from '../runtime/services.js';
import { Integrations } from './Integrations';

const translate = (key, params) => params?.index ? 'Client ' + params.index : key;
const token = (id, name, extra = {}) => ({
  id, name, accessMode: 'write', prefix: 'preview', expiresAt: '2027-01-21T00:00:00Z', ...extra
});
const settings = (overrides = {}) => ({
  baseUrl: '/api', accessRevision: 7, maxActiveTokens: 2, maxBatchSize: 24, tokens: [], ...overrides
});
const mcp = (clients = [], maxClients = 3) => ({
  resource: 'https://app.example.test/mcp', clients, maxClients, accessMode: 'blocked'
});
const automatic = {
  token: token('oauth', 'Connected app', { lastUsedAt: '2026-03-01T10:00:00Z' }),
  clientId: 'external-id', redirectUri: 'https://client.example.test/callback', manual: false
};
const manual = { token: token('manual', 'Manual app', { expiresAt: null }), manual: true };

let root, host, scope;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  scope = new Injector();
});
afterEach(() => {
  act(() => root.unmount());
  scope.destroy();
  host.remove();
  history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

function field(name) { return '[data-guide-field="' + name + '"]'; }
function find(selector) {
  const node = host.querySelector(selector);
  if (!node) throw new Error('Missing integration control ' + selector);
  return node;
}
async function click(selector) {
  await act(async () => find(selector).click());
}
const confirm = () => click('.dialog-actions button:last-child');
const cancel = () => click('.dialog-actions button:first-child');
const closePopup = context => click('[data-guide-surface="' + context + '"] .ui-popup__close');

async function changeLevel(container, index) {
  await click(field(container) + ' button');
  const input = find(field('integration-access-level'));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(index));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function setup({ admin = false, operator = false, nested = false, initial = settings(), api = {} } = {}) {
  const profiles = {
    activeUserId: signal('alice'), activeUserIsAdmin: signal(admin), activeUserIsOperator: signal(operator)
  };
  const integrations = {
    absoluteBaseUrl: path => new URL(path, 'https://app.example.test').href,
    loadSettings: vi.fn().mockResolvedValue(initial),
    createToken: vi.fn(), revokeToken: vi.fn(), saveSettings: vi.fn(),
    createMcpClient: vi.fn(), revokeMcpClient: vi.fn(), ...api
  };
  const close = vi.fn(), release = vi.fn();
  const guide = { registerContext: vi.fn(key => () => release(key)) };
  scope.values.set(IntegrationService, integrations);
  const account = signal('account');
  scope.values.set(SessionService, { activeUserId: account });
  scope.values.set(ACTIVE_PROFILE, profiles);
  const store = scope.get(IntegrationSettingsStore);
  const services = { integrationSettings: store, profiles, integrations, guide };
  await act(async () => root.render(<Integrations t={translate} services={services} close={close} nested={nested}/>));
  return { store, profiles, account, integrations, close, guide, release };
}

describe('Integration settings', () => {
  it('retries an unavailable load, showing loading state and the resolved endpoint once ready', async () => {
    let finish;
    const loadSettings = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await setup({ api: { loadSettings } });
    expect(find('[role="alert"]').textContent).toBe('integration.load.failed');
    expect(host.querySelector(field('integration-tokens'))).toBeNull();
    await click(field('integration-settings') + ' button');
    expect(find('[role="status"]').textContent).toBe('integration.loading');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => finish(settings()));
    expect(loadSettings.mock.calls).toEqual([[false], [false]]);
    expect(find(field('integration-base-url') + ' input').value).toBe('https://app.example.test/api');
    expect(find(field('integration-base-url')).textContent).toContain('24');
    expect(find(field('integration-tokens')).textContent).toContain('integration.token.empty');
  });

  it('keeps administrator instructions and guide context inside the nested settings popup', async () => {
    const { close, guide, integrations, release } = await setup({ admin: true, nested: true });
    expect(integrations.loadSettings).toHaveBeenCalledExactlyOnceWith(true);
    expect(guide.registerContext).toHaveBeenCalledWith('profile.integrations');
    expect(host.textContent).toContain('integration.roles.summary');
    expect(host.textContent).not.toContain('integration.batch.maximum');
    await click('[data-guide-control="integration-help"]');
    expect(guide.registerContext).toHaveBeenLastCalledWith('profile.integration-help');
    expect(host.textContent).toContain('admin.api.help');
    expect(host.querySelectorAll(field('integration-help-setup') + ' li')).toHaveLength(5);
    expect(host.querySelectorAll(field('integration-help-levels') + ' strong')).toHaveLength(4);
    expect(find(field('integration-help-roles')).textContent).toContain('integration.roles.help');
    expect(find(field('integration-help-manual')).textContent).toContain('mcp.local.only');
    await closePopup('profile.integration-help');
    expect(release).toHaveBeenCalledWith('profile.integration-help');
    expect(close).not.toHaveBeenCalled();
    await closePopup('profile.integrations');
    expect(close).toHaveBeenCalledOnce();
  });

  it('does not show administrator instructions to an operator and discards an unapplied access edit', async () => {
    const { integrations, store } = await setup({
      operator: true, initial: settings({ tokens: [token('existing', 'Existing')] })
    });
    expect(integrations.loadSettings).toHaveBeenCalledExactlyOnceWith(false);
    await click('[data-guide-control="integration-help"]');
    expect(host.textContent).not.toContain('admin.api.help');
    await closePopup('profile.integration-help');
    await changeLevel('integration-token-access', 4);
    expect(find(field('integration-access-description')).textContent).toBe('integration.access.full.description');
    expect(find(field('integration-access-editor')).textContent).toContain('integration.roles.summary');
    await click(field('integration-access-editor') + ' .actions button:first-child');
    expect(store.dirty()).toBe(false);
    expect(host.querySelector(field('integration-access-save'))).toBeNull();
    expect(find(field('integration-token-access') + ' button').textContent).toBe('integration.access.write');
  });

  it('requires confirmation before revocation, supports retry and releases the active key limit on success', async () => {
    const connected = token('existing', 'Browser', { claimedAt: '2026-01-02T00:00:00Z', claimedAddress: '192.0.2.1' });
    const { integrations } = await setup({ admin: true, initial: settings({ tokens: [connected], maxActiveTokens: 1 }) });
    const row = find(field('integration-token-row'));
    expect(row.textContent).toContain('Browser · connected');
    expect(row.textContent).toContain('192.0.2.1');
    expect(row.querySelector('code').textContent).toBe('preview…');
    expect(find(field('generate-integration-token')).disabled).toBe(true);
    await click(field('integration-token-actions'));
    expect(find('.dialog-warning').textContent).toBe('integration.token.revoke.warning');
    await cancel();
    expect(integrations.revokeToken).not.toHaveBeenCalled();
    integrations.revokeToken.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    await click(field('integration-token-actions'));
    await confirm();
    expect(find('.dialog-error').textContent).toBe('integration.mutation.failed');
    expect(find(field('integration-token-row'))).toBe(row);
    await confirm();
    expect(integrations.revokeToken.mock.calls).toEqual([['existing', true], ['existing', true]]);
    expect(host.querySelector('.dialog-actions')).toBeNull();
    expect(host.querySelector(field('integration-token-row'))).toBeNull();
    expect(find(field('generate-integration-token')).disabled).toBe(false);
  });

  it('disables duplicate submissions in flight and removes the revealed value when its token is revoked', async () => {
    const { integrations, close } = await setup({ nested: true });
    let finish;
    integrations.createToken.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await click(field('generate-integration-token'));
    await confirm();
    expect(find('.dialog-actions button:first-child').disabled).toBe(true);
    expect(find('.dialog-actions button:last-child').disabled).toBe(true);
    expect(host.querySelector('.ui-popup__close')).toBeNull();
    expect(find('.ui-popup__backdrop').disabled).toBe(true);
    await click('.ui-popup__backdrop');
    expect(close).not.toHaveBeenCalled();
    await confirm();
    expect(integrations.createToken).toHaveBeenCalledExactlyOnceWith('Client 1', 90, false);
    await act(async () => finish({ token: token('new', 'New app'), value: 'test-once' }));
    expect(find(field('integration-token-row') + ' input').value).toBe('test-once');
    expect(find(field('integration-token-row')).textContent).toContain('unconnected');
    await click(field('integration-token-actions'));
    await confirm();
    expect(integrations.revokeToken).toHaveBeenCalledExactlyOnceWith('new', false);
    expect(host.innerHTML).not.toContain('test-once');
  });

  it.each([true, false])('tracks the correct identity when admin mode is %s', async admin => {
    const { account, profiles, integrations } = await setup({ admin });
    await click(field('generate-integration-token'));
    const owner = admin ? account : profiles.activeUserId;
    const unrelated = admin ? profiles.activeUserId : account;
    await act(async () => unrelated.set('unrelated-change'));
    expect(integrations.loadSettings).toHaveBeenCalledOnce();
    expect(host.querySelector('.dialog-actions')).not.toBeNull();
    await act(async () => owner.set('new-owner'));
    expect(host.querySelector('.dialog-actions')).toBeNull();
    expect(integrations.loadSettings.mock.calls).toEqual([[admin], [admin]]);
    expect(integrations.createToken).not.toHaveBeenCalled();
  });

  it('exposes only the last newly generated value and masks inactive and persisted values', async () => {
    const { integrations } = await setup({ initial: settings({
      maxActiveTokens: 3, tokens: [token('existing', 'Earlier', { prefix: 'old', expiresAt: 'unavailable' })]
    }) });
    integrations.createToken
      .mockResolvedValueOnce({ token: token('first', 'Client 2'), value: 'first-once' })
      .mockResolvedValueOnce({ token: token('second', 'Client 3'), value: 'second-once' });
    expect(find(field('integration-token-row')).textContent).toContain('integration.token.expires —');
    expect(host.querySelector(field('integration-token-row') + ' input')).toBeNull();
    for (const value of ['first-once', 'second-once']) {
      await click(field('generate-integration-token'));
      await confirm();
      expect(host.querySelectorAll(field('integration-token-row') + ' input')).toHaveLength(1);
      expect(find(field('integration-token-row') + ' input').value).toBe(value);
    }
    expect(host.innerHTML).not.toContain('first-once');
    expect([...host.querySelectorAll(field('integration-token-row') + ' code')].map(code => code.textContent))
      .toEqual(['preview…', 'old…']);
    expect(integrations.createToken.mock.calls).toEqual([['Client 2', 90, false], ['Client 3', 90, false]]);
    expect(find(field('generate-integration-token')).disabled).toBe(true);
  });

  it('drops a pending generation after switching the active profile before the response arrives', async () => {
    const { profiles, integrations } = await setup();
    let finish;
    integrations.createToken.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await click(field('generate-integration-token'));
    await confirm();
    await act(async () => profiles.activeUserId.set('bob'));
    await act(async () => finish({ token: token('old', 'Former profile'), value: 'old-value' }));
    expect(host.innerHTML).not.toContain('old-value');
    expect(host.querySelector(field('integration-token-row'))).toBeNull();
    expect(host.querySelector('.dialog-actions')).toBeNull();
    expect(find(field('generate-integration-token')).disabled).toBe(false);
  });
});

describe('MCP connections', () => {
  it('separates automatic permissions from manual clients and discloses client details only on request', async () => {
    const { guide, release } = await setup({ initial: settings({ mcp: mcp([automatic, manual]) }) });
    expect(find(field('mcp-url') + ' input').value).toBe('https://app.example.test/mcp');
    const permissions = find(field('mcp-permissions'));
    expect(permissions.textContent).toContain('Connected app');
    expect(permissions.textContent).toContain('mcp.last.used');
    expect(permissions.textContent).not.toContain('Manual app');
    expect(host.querySelector(field('mcp-client-id'))).toBeNull();
    expect(find(field('mcp-advanced')).textContent).toContain('(1)');
    await click(field('mcp-connection-actions'));
    expect(guide.registerContext).toHaveBeenLastCalledWith('profile.mcp-details');
    expect(find(field('mcp-client-id') + ' input').value).toBe('external-id');
    expect(find(field('mcp-client-callback') + ' input').value).toBe('https://client.example.test/callback');
    expect(host.querySelector(field('mcp-client-secret'))).toBeNull();
    await closePopup('profile.mcp-details');
    expect(release).toHaveBeenCalledWith('profile.mcp-details');
    await click(field('mcp-advanced'));
    const advanced = find(field('mcp-manual-keys'));
    expect(advanced.textContent).toContain('Manual app');
    expect(advanced.textContent).toContain('integration.token.expires —');
    expect(advanced.textContent).not.toContain('Connected app');
    expect(find(field('mcp-client-id') + ' input').value).toBe('manual');
    expect(host.querySelector(field('mcp-client-callback'))).toBeNull();
    await closePopup('profile.mcp-advanced');
    expect(release).toHaveBeenCalledWith('profile.mcp-advanced');
  });

  it('counts automatic connections against capacity but numbers new manual clients independently', async () => {
    const { integrations, store } = await setup({ initial: settings({ mcp: mcp([automatic, manual], 3) }) });
    integrations.createMcpClient.mockResolvedValue({
      client: { token: token('new', 'Client 2'), clientId: 'new-client' }, secret: 'example-secret'
    });
    await click(field('mcp-advanced'));
    await click(field('mcp-generate'));
    expect(integrations.createMcpClient).toHaveBeenCalledExactlyOnceWith({ name: 'Client 2' });
    const panel = find(field('mcp-manual-keys'));
    expect(panel.textContent).toContain('3 / 3');
    expect(find(field('mcp-generate')).disabled).toBe(true);
    const rows = panel.querySelectorAll(field('mcp-connection'));
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(field('mcp-client-secret') + ' input').value).toBe('example-secret');
    expect(rows[1].querySelector(field('mcp-client-secret'))).toBeNull();
    await click(field('mcp-manual-keys') + ' ' + field('mcp-client-revoke'));
    expect(integrations.revokeMcpClient).not.toHaveBeenCalled();
    await confirm();
    expect(integrations.revokeMcpClient).toHaveBeenCalledExactlyOnceWith('new');
    expect(store.secret()).toBe('');
    expect(store.secretClientId()).toBe('');
    expect(host.innerHTML).not.toContain('example-secret');
    expect(find(field('mcp-generate')).disabled).toBe(false);
  });

  it('keeps the editor usable after a failed manual registration and clears secrets on account switches', async () => {
    const { integrations, profiles } = await setup({ initial: settings({ mcp: mcp() }) });
    integrations.createMcpClient.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      client: { token: token('created', 'First') }, secret: 'first-only'
    });
    expect(find(field('mcp-permissions')).textContent).toBe('mcp.empty');
    await click(field('mcp-advanced'));
    expect(find(field('mcp-manual-keys')).textContent).toContain('integration.token.empty');
    await click(field('mcp-generate'));
    expect(find('[role="alert"]').textContent).toBe('integration.mutation.failed');
    expect(find(field('mcp-generate')).disabled).toBe(false);
    await click(field('mcp-generate'));
    expect(find(field('mcp-client-secret') + ' input').value).toBe('first-only');
    await act(async () => profiles.activeUserId.set('bob'));
    expect(host.innerHTML).not.toContain('first-only');
    expect(host.querySelector(field('mcp-manual-keys'))).toBeNull();
    expect(find(field('mcp-advanced')).textContent).toContain('(0)');
  });

  it('submits one explicit access revision after reconciling draft edits with a new connection', async () => {
    const initial = settings({ tokens: [token('api', 'Public API')], mcp: mcp([automatic]) });
    const { integrations, close, store } = await setup({ initial });
    await changeLevel('mcp-main-access', 3);
    await click(field('integration-access-apply'));
    await changeLevel('mcp-client-access', 4);
    expect(find(field('integration-access-editor')).textContent).toContain('integration.access.mcp.limit');
    await click(field('integration-access-apply'));
    expect(store.dirty()).toBe(true);
    expect(integrations.saveSettings).not.toHaveBeenCalled();
    const client = { token: token('new', 'New') };
    integrations.createMcpClient.mockResolvedValueOnce({ client, secret: 'temporary' });
    await click(field('mcp-advanced'));
    await click(field('mcp-generate'));
    await closePopup('profile.mcp-advanced');
    const saved = settings({
      accessRevision: 8, tokens: initial.tokens, mcp: {
        ...initial.mcp, accessMode: 'read', clients: [client, { ...automatic, token: { ...automatic.token, accessMode: 'full' } }]
      }
    });
    integrations.saveSettings.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(saved);
    await click(field('integration-access-save'));
    const request = { accessRevision: 7, mcpAccess: 'read', clients: [
      { id: 'api', accessMode: 'write' }, { id: 'new', accessMode: 'write' }, { id: 'oauth', accessMode: 'full' }
    ] };
    expect(integrations.saveSettings).toHaveBeenLastCalledWith(request, false);
    expect(close).not.toHaveBeenCalled();
    expect(find('[role="alert"]').textContent).toBe('integration.access.save.failed');
    await click(field('integration-access-save'));
    expect(integrations.saveSettings.mock.calls).toEqual([[request, false], [request, false]]);
    expect(close).toHaveBeenCalledOnce();
    expect(store.dirty()).toBe(false);
    expect(host.querySelector(field('integration-access-save'))).toBeNull();
  });

  it('retains the permission after cancelling a revocation and removes only the confirmed OAuth client', async () => {
    const { integrations } = await setup({ initial: settings({ mcp: mcp([automatic, manual]) }) });
    await click(field('mcp-client-revoke'));
    await cancel();
    expect(integrations.revokeMcpClient).not.toHaveBeenCalled();
    expect(find(field('mcp-permissions')).textContent).toContain('Connected app');
    await click(field('mcp-client-revoke'));
    await confirm();
    expect(integrations.revokeMcpClient).toHaveBeenCalledExactlyOnceWith('oauth');
    expect(find(field('mcp-permissions')).textContent).toBe('mcp.empty');
    expect(find(field('mcp-advanced')).textContent).toContain('(1)');
  });
});
