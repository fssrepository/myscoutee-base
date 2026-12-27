import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CopyLinkComponent, DialogStore, OverlayNavigationStore, PopupComponent, RateComponent, provideUiTranslations
} from '@fssrepository/myscoutee-components';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { IntegrationService } from '@common/app/shared/core/base/services/integrations/integration.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import type { IntegrationSettingsDto, IntegrationTokenDto } from '@common/app/shared/core/contracts/integrations/integration.interface';
import { IntegrationSettingsStore } from '@common/app/shared/ui/context/stores/profile/integration-settings.store';
import { IntegrationAccessButtonComponent } from './integration-access-button.component';
import { IntegrationSettingsPopupComponent } from './integration-settings-popup.component';

const date = '2026-10-10T12:00:00Z';
const key: IntegrationTokenDto = {
  id: 'api', name: 'Existing key', prefix: 'prior', createdAt: date, expiresAt: date, claimedAt: date,
  lastUsedAt: null, claimedAddress: '192.0.2.1', accessMode: 'read'
};
const generated = {
  token: { ...key, id: 'api-new', name: 'Client 2', prefix: 'new', claimedAt: null, claimedAddress: null },
  value: 'sample-token-value'
};
const oauth = {
  clientId: 'app-client', token: { ...key, id: 'oauth', name: 'Connected app' },
  redirectUri: 'https://app.example.test/return', manual: false
};
const config: IntegrationSettingsDto = {
  baseUrl: '/api/v1', maxBatchSize: 64, maxActiveTokens: 2, accessRevision: 7, tokens: [key],
  mcp: { resource: 'https://example.test/mcp', clients: [oauth], maxClients: 2, remoteEnabled: true, accessMode: 'write' }
};
const generate = '.integration-generate-action[data-guide-control=integration-generate] button';
const revoke = '.integration-token-action button';

type SettingsOptions = { admin?: boolean; readOnly?: boolean; value?: IntegrationSettingsDto; error?: boolean };

function configureSettings(options: SettingsOptions = {}) {
  const owner = signal('member');
  const account = signal('admin');
  const guideContexts = new Set<string>();
  const dialogs = { open: vi.fn() };
  const api = {
    loadSettings: vi.fn().mockResolvedValue(options.value ?? config), saveSettings: vi.fn(),
    createToken: vi.fn().mockResolvedValue(generated), revokeToken: vi.fn().mockResolvedValue(undefined),
    createMcpClient: vi.fn(), revokeMcpClient: vi.fn().mockResolvedValue(undefined),
    absoluteBaseUrl: (path: string) => 'https://example.test' + path
  };
  if (options.error) api.loadSettings.mockRejectedValueOnce(new Error('offline'));
  TestBed.configureTestingModule({ providers: [
    provideUiTranslations(I18nService), IntegrationSettingsStore,
    { provide: I18nService, useValue: {
      revision: signal(0), currentLanguage: () => 'en', translate: (text: string) => text,
      translateParams: (text: string, values: { index?: number; name?: string }) =>
        values.index ? 'Client ' + values.index : text + ' ' + values.name
    } },
    { provide: ACTIVE_PROFILE, useValue: { activeUserId: owner } },
    { provide: SessionService, useValue: { activeUserId: account } },
    { provide: IntegrationService, useValue: api }, { provide: DialogStore, useValue: dialogs },
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
    { provide: ExplanationGuideService, useValue: {
      registerContext(name: string) { guideContexts.add(name); return () => guideContexts.delete(name); },
      popupOpen: signal(false)
    } }
  ] });
  return { owner, account, guideContexts, dialogs, api };
}

async function settings(options: SettingsOptions = {}) {
  const { owner, account, guideContexts, dialogs, api } = configureSettings(options);
  const fixture = TestBed.createComponent(IntegrationSettingsPopupComponent);
  const closed = vi.fn();
  const view = fixture.componentInstance;
  view.closed.subscribe(closed);
  const host = fixture.nativeElement as HTMLElement;
  const store = view.store;
  const render = () => fixture.detectChanges();
  const click = (selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    if (!button) throw new Error('Missing button ' + selector);
    button.click();
    render();
  };
  const popup = (title = 'integration.title') => {
    const popups = fixture.debugElement.queryAll(By.directive(PopupComponent));
    const model = popups.map(item => (item.componentInstance as PopupComponent).model).find(value => value?.title === title);
    if (!model) throw new Error('Missing popup ' + title);
    return model;
  };
  const header = (id: string, title?: string) => {
    const model = popup(title);
    const action = model.headerActions?.find(item => item.id === id);
    if (!action) throw new Error('Missing header action ' + id);
    model.onAction!({ action, sourceEvent: new Event('click') });
    render();
  };
  const lastDialog = () => dialogs.open.mock.calls.at(-1)![0];
  const links = () => fixture.debugElement.queryAll(By.directive(CopyLinkComponent))
    .map(item => item.componentInstance as CopyLinkComponent);
  const ready = () => vi.waitFor(() => { render(); expect(store.loading() || store.busy()).toBe(false); });
  fixture.componentRef.setInput('adminMode', options.admin ?? false);
  fixture.componentRef.setInput('roleReadOnly', options.readOnly ?? false);
  render();
  expect(host.querySelector('[aria-busy=true].integration-settings-loading')).not.toBeNull();
  await ready();
  return { fixture, host, render, click, popup, header, api, dialogs, lastDialog, links, owner, account,
    closed, store, ready, guideContexts };
}

describe('Integration settings and connected applications', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('distinguishes connected and unclaimed keys, keeping persisted values masked and non-copyable', async () => {
    const { host, links, click, api, dialogs } = await settings({ value: {
      ...config, tokens: [key, { ...generated.token, expiresAt: 'unavailable' }]
    } });
    expect(api.loadSettings).toHaveBeenCalledExactlyOnceWith(false);
    expect(host.textContent).toContain('integration.batch.maximum 64');
    expect(host.textContent).toContain('192.0.2.1');
    const statuses = host.querySelectorAll('.integration-token-status');
    expect(Array.from(statuses, icon => icon.getAttribute('aria-label'))).toEqual(['connected', 'unconnected']);
    expect(host.querySelectorAll('.integration-token-meta')[1].textContent).toContain('—');
    expect(links()[0].value()).toBe('https://example.test/api/v1');
    expect(links().slice(1, 3).map(link => [link.value(), link.disabled()])).toEqual([['prior…', true], ['new…', true]]);
    click(generate);
    expect(dialogs.open).not.toHaveBeenCalled();
  });

  it('requires confirmation before generating and revoking a key, revealing only the current value', async () => {
    const { api, click, lastDialog, links, render, host } = await settings();
    click(generate);
    expect(lastDialog()).toMatchObject({ title: 'integration.token.generate.confirm.title', confirmTone: 'accent' });
    expect(api.createToken).not.toHaveBeenCalled();
    await lastDialog().onConfirm();
    render();
    expect(api.createToken).toHaveBeenCalledExactlyOnceWith('Client 2', 90, false);
    expect(host.textContent).toContain('integration.token.copy.now');
    expect(links().slice(1, 3).map(link => [link.value(), link.disabled()])).toEqual([
      [generated.value, false], ['prior…', true]
    ]);
    click(revoke);
    expect(lastDialog()).toMatchObject({ warningMessage: 'integration.token.revoke.warning', confirmTone: 'danger' });
    expect(api.revokeToken).not.toHaveBeenCalled();
    await lastDialog().onConfirm();
    render();
    expect(api.revokeToken).toHaveBeenCalledExactlyOnceWith('api-new', false);
    expect(host.textContent).not.toContain('integration.token.copy.now');
    expect(links().some(link => link.value() === generated.value)).toBe(false);
    expect(api.loadSettings).toHaveBeenCalledOnce();
  });

  it('blocks closing while a key is being generated and drops an outdated response on account change', async () => {
    const { api, click, lastDialog, links, render, owner, ready, closed, popup, host } = await settings();
    let finish!: (value: typeof generated) => void;
    api.createToken.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    click(generate);
    const creating = lastDialog().onConfirm();
    render();
    expect(host.querySelector<HTMLButtonElement>(generate)?.disabled).toBe(true);
    popup().onClose!(new Event('close'));
    expect(closed).not.toHaveBeenCalled();
    owner.set('new-owner');
    render();
    await ready();
    finish(generated);
    await creating;
    render();
    expect(api.loadSettings).toHaveBeenCalledTimes(2);
    expect(links().some(link => link.value() === generated.value)).toBe(false);
    expect(host.textContent).not.toContain('integration.token.copy.now');
  });

  it('shows a dash when a connected key has no expiry', async () => {
    const { fixture } = await settings();
    expect(fixture.componentInstance['formatDate'](null)).toBe('—');
  });

  it('makes a failed load visible, then renders the empty state after retry', async () => {
    const { fixture, api, popup, store, render, host } = await settings({ error: true, value: { ...config, tokens: [], mcp: null } });
    expect(fixture.componentInstance['baseUrl']()).toBe('https://example.test');
    expect(fixture.componentInstance['tokens']()).toEqual([]);
    expect(popup().errorMessage).toBe('integration.load.failed');
    expect(host.querySelector('.integration-token-list')).toBeNull();
    await store.reload();
    render();
    expect(api.loadSettings).toHaveBeenCalledTimes(2);
    expect(popup().errorMessage).toBe('');
    expect(host.querySelector('.integration-empty-state')?.textContent).toContain('integration.token.empty');
  });

  it.each([true, false])('tracks role-specific help and the correct owner in admin mode %s', async admin => {
    const { header, popup, host, guideContexts, owner, account, ready, render, api, closed } =
      await settings({ admin, readOnly: true });
    expect(popup().subtitle).toBe('integration.roles.summary');
    expect(host.textContent?.includes('integration.batch.maximum')).toBe(!admin);
    header('integration-help');
    expect(guideContexts.has('profile.integration-help')).toBe(true);
    expect(host.querySelector('[data-guide-field=integration-help-setup]')?.textContent).toContain('mcp.setup.approve');
    expect(host.querySelector('.integration-help-body')?.textContent?.includes('admin.api.help')).toBe(admin);
    popup('integration.help.title').onClose!(new Event('close'));
    render();
    expect(guideContexts.has('profile.integration-help')).toBe(false);
    (admin ? owner : account).set('not-owner');
    render();
    expect(api.loadSettings).toHaveBeenCalledOnce();
    (admin ? account : owner).set('new-owner');
    render();
    await ready();
    expect(api.loadSettings.mock.calls).toEqual([[admin], [admin]]);
    popup().onClose!(new Event('close'));
    render();
    expect(closed).toHaveBeenCalledOnce();
    expect(host.querySelector('app-popup')).toBeNull();
    expect(guideContexts.size).toBe(0);
  });

  it('closes the unsaved permission editor when another account supplies the settings', async () => {
    const { click, store, owner, render, ready, api } = await settings();
    click('[data-guide-field=integration-token-access] button');
    expect(document.querySelector('.access-description')).not.toBeNull();
    owner.set('replacement');
    render();
    await ready();
    expect(api.loadSettings).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.access-description')).toBeNull();
    expect(store.dirty()).toBe(false);
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('applies an access draft locally, reports conflicts, and only closes after retry succeeds', async () => {
    const { fixture, click, store, header, render, popup, closed, api, ready } = await settings();
    click('[data-guide-field=integration-token-access] button');
    const control = fixture.debugElement.query(By.directive(RateComponent)).componentInstance as RateComponent;
    expect(control.config?.value).toBe(3);
    control.valueChange.emit(4);
    render();
    expect(document.querySelector('.access-description')?.textContent).toContain('integration.access.full.description');
    expect(store.dirty()).toBe(false);
    header('apply', 'integration.access.title');
    expect(store.dirty()).toBe(true);
    expect(api.saveSettings).not.toHaveBeenCalled();
    api.saveSettings.mockRejectedValueOnce({ status: 409 }).mockResolvedValueOnce(config);
    header('integration-save');
    await ready();
    expect(popup().errorMessage).toBe('integration.access.conflict');
    expect(closed).not.toHaveBeenCalled();
    expect(api.saveSettings).toHaveBeenCalledWith({
      accessRevision: 7, mcpAccess: 'write', clients: [{ id: 'api', accessMode: 'full' }, { id: 'oauth', accessMode: 'read' }]
    }, false);
    header('integration-save');
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(store.settings()).toBeNull();
  });

  it('keeps OAuth details separate from manual client setup and removes a one-time client secret on revocation', async () => {
    const { api, click, store, popup, links, lastDialog, ready, render, host } = await settings();
    expect(host.querySelector('[data-guide-field=mcp-connection]')?.textContent).toContain('Connected app');
    click('[data-guide-field=mcp-connection-actions] button');
    expect(links().map(link => link.value())).toContain(oauth.redirectUri);
    popup('mcp.technical.details').onClose!(new Event('close'));
    render();
    expect(links().map(link => link.value())).not.toContain(oauth.redirectUri);
    click('[data-guide-field=mcp-advanced] button');
    expect(document.querySelector('[data-guide-field=mcp-manual-keys]')?.textContent).not.toContain('Connected app');
    const client = { manual: true, token: { ...key, id: 'manual', name: 'Manual app' }, redirectUri: '' };
    api.createMcpClient.mockResolvedValueOnce({ client, secret: 'example-once' });
    click('[data-guide-field=mcp-generate] button');
    await ready();
    expect(api.createMcpClient).toHaveBeenCalledExactlyOnceWith({ name: 'Client 1' });
    expect(links().map(link => link.value())).toContain('example-once');
    expect(document.querySelector<HTMLButtonElement>('[data-guide-field=mcp-generate] button')?.disabled).toBe(true);
    click('[data-guide-field=mcp-client-revoke] button');
    expect(api.revokeMcpClient).not.toHaveBeenCalled();
    await lastDialog().onConfirm();
    render();
    expect(api.revokeMcpClient).toHaveBeenCalledExactlyOnceWith('manual');
    expect(store.secret()).toBe('');
    expect(links().map(link => link.value())).not.toContain('example-once');
    expect(store.mcp()?.clients).toEqual([oauth]);
  });

  it('discards unsaved access changes on close and reports client-specific limits separately from the MCP endpoint', async () => {
    const { click, popup, render, fixture, guideContexts, store, host } = await settings({ readOnly: true });
    click('[data-guide-field=mcp-main-access] button');
    expect(popup('integration.access.title')).toMatchObject({ subtitle: 'mcp.url', translateSubtitle: true });
    expect(host.querySelector('.access-editor')?.textContent).toContain('integration.roles.summary');
    expect(host.querySelector('.access-editor')?.textContent).not.toContain('integration.access.mcp.limit');
    const control = fixture.debugElement.query(By.directive(RateComponent)).componentInstance as RateComponent;
    control.valueChange.emit(3);
    render();
    expect(popup('integration.access.title').headerActions?.[0].id).toBe('apply');
    popup('integration.access.title').onClose!(new Event('close'));
    render();
    expect(store.dirty()).toBe(false);
    expect(guideContexts.has('profile.integration-access')).toBe(false);
    click('[data-guide-field=mcp-client-access] button');
    expect(popup('integration.access.title')).toMatchObject({ subtitle: 'Connected app', translateSubtitle: false });
    expect(host.querySelector('.access-editor')?.textContent).toContain('integration.access.mcp.limit');
  });

  it('keeps the most recently issued key visible when revoking a different key', async () => {
    const { click, lastDialog, render, host, links, api } = await settings();
    click(generate);
    await lastDialog().onConfirm();
    render();
    host.querySelectorAll<HTMLButtonElement>(revoke)[1].click();
    await lastDialog().onConfirm();
    render();
    expect(api.revokeToken).toHaveBeenCalledExactlyOnceWith(key.id, false);
    expect(links().some(link => link.value() === generated.value && !link.disabled())).toBe(true);
    expect(host.textContent).not.toContain(key.name);
  });

  it('ignores rapid generate and revoke clicks after confirmation starts and before disabled buttons repaint', async () => {
    const { click, lastDialog, dialogs, host, api } = await settings();
    click(generate);
    const pending = lastDialog().onConfirm();
    host.querySelector<HTMLButtonElement>(generate)!.click();
    host.querySelector<HTMLButtonElement>(revoke)!.click();
    await pending;
    expect(dialogs.open).toHaveBeenCalledOnce();
    expect(api.createToken).toHaveBeenCalledOnce();
    expect(api.revokeToken).not.toHaveBeenCalled();
  });

  it('shows last use and fallback client identifiers, then removes a revoked connection after confirmation', async () => {
    const used = { ...oauth, clientId: '', token: { ...oauth.token, lastUsedAt: date } };
    const manual = { ...oauth, manual: true, clientId: 'desk', token: { ...key, id: 'desk-id', lastUsedAt: date } };
    const { click, popup, links, host, render, lastDialog, api } = await settings({ value: {
      ...config, mcp: { ...config.mcp!, clients: [used, manual] }
    } });
    expect(host.querySelector('[data-guide-field=mcp-permissions]')?.textContent).toContain('mcp.last.used');
    click('[data-guide-field=mcp-connection-actions] button');
    expect(links().some(link => link.value() === used.token.id)).toBe(true);
    popup('mcp.technical.details').onClose!(new Event('close'));
    render();
    click('[data-guide-field=mcp-advanced] button');
    expect(host.querySelector('[data-guide-field=mcp-manual-keys]')?.textContent).toContain('mcp.last.used');
    expect(links().some(link => link.value() === 'desk')).toBe(true);
    popup('mcp.advanced').onClose!(new Event('close'));
    render();
    expect(host.querySelector('[data-guide-field=mcp-manual-keys]')).toBeNull();
    host.querySelectorAll<HTMLButtonElement>('[data-guide-field=mcp-connection-actions] button')[1].click();
    expect(api.revokeMcpClient).not.toHaveBeenCalled();
    await lastDialog().onConfirm();
    render();
    expect(api.revokeMcpClient).toHaveBeenCalledWith(used.token.id);
    expect(host.querySelector('[data-guide-field=mcp-permissions]')?.textContent).toContain('mcp.empty');
  });

  it('stops showing connection details when a settings refresh removes the client', async () => {
    const { click, api, store, links, render, guideContexts } = await settings();
    click('[data-guide-field=mcp-connection-actions] button');
    expect(links().some(link => link.value() === oauth.redirectUri)).toBe(true);
    api.loadSettings.mockResolvedValueOnce({ ...config, mcp: { ...config.mcp, clients: [] } });
    await store.reload();
    render();
    expect(links().some(link => link.value() === oauth.redirectUri)).toBe(false);
    expect(guideContexts.has('profile.mcp-details')).toBe(false);
  });
  it('displays the temporary secret only in the newly registered client details', async () => {
    const { store, popup, api, render, links } = await settings();
    const client = { ...oauth, clientId: 'other', token: { ...oauth.token, id: 'other', name: 'Other' } };
    api.createMcpClient.mockResolvedValueOnce({ client, secret: 'example-issued-once' });
    expect(await store.create({ name: 'Other' })).toBe(true);
    render();
    const buttons = document.querySelectorAll<HTMLButtonElement>('[data-guide-field=mcp-connection-actions] button');
    for (const index of [0, 2]) {
      buttons[index].click();
      render();
      const values = links().map(link => link.value());
      expect(values.includes('example-issued-once')).toBe(values.includes('other'));
      popup('mcp.technical.details').onClose!(new Event('close'));
      render();
      expect(links().map(link => link.value())).not.toContain('example-issued-once');
    }
    expect(buttons.length).toBe(4);
  });

  it('shows pending work while a token is created without an MCP endpoint', async () => {
    const { api, click, lastDialog, render, host } = await settings({ value: { ...config, mcp: null } });
    let finish!: (value: typeof generated) => void;
    api.createToken.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    click(generate);
    const pending = lastDialog().onConfirm();
    render();
    const connections = host.querySelector('app-mcp-connections')!;
    expect(connections.textContent).toContain('integration.loading');
    finish(generated);
    await pending;
    render();
    expect(connections.textContent).not.toContain('integration.loading');
  });

  it('ignores retired header and token actions, including clicks without a revoke context', async () => {
    const { fixture, popup, dialogs, api } = await settings();
    const menu = (selector: string) => fixture.debugElement.query(By.css(selector));
    popup().onAction!({ action: { id: 'retired', icon: 'close' }, sourceEvent: new Event('click') });
    menu('.integration-generate-action').triggerEventHandler('itemSelect', { id: 'retired' });
    menu('.integration-token-action').triggerEventHandler('itemSelect', { id: 'retired' });
    menu('.integration-token-action').triggerEventHandler('itemSelect', { context: { action: 'open' } });
    expect(dialogs.open).not.toHaveBeenCalled();
    expect(api.saveSettings).not.toHaveBeenCalled();
    expect(api.revokeToken).not.toHaveBeenCalled();
  });

  it('proposes the first client name when no API tokens exist yet', async () => {
    const { click, lastDialog } = await settings({ value: { ...config, tokens: [] } });
    click(generate);
    expect(lastDialog().message).toContain('Client 1');
  });

  it('drops pending access changes when the same button survives an owner switch', async () => {
    const { owner, guideContexts, api } = configureSettings();
    const fixture = TestBed.createComponent(IntegrationAccessButtonComponent);
    const store = TestBed.inject(IntegrationSettingsStore);
    await store.open();
    fixture.detectChanges();
    fixture.nativeElement.querySelector('app-menu button').click();
    fixture.detectChanges();
    const rate = fixture.debugElement.query(By.directive(RateComponent)).componentInstance as RateComponent;
    rate.valueChange.emit(4);
    fixture.detectChanges();
    expect(document.querySelector('.access-description')?.textContent).toContain('integration.access.full.description');
    expect(guideContexts.has('profile.integration-access')).toBe(true);

    owner.set('another-member');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.loadSettings).toHaveBeenCalledTimes(2);
    expect(guideContexts.has('profile.integration-access')).toBe(false);
    expect(document.querySelector('.access-description')).toBeNull();
    expect(store.dirty()).toBe(false);
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('defaults an invalid access level to write and abandons it after a change of owner', async () => {
    const { fixture, click, store, owner, render, ready, guideContexts } = await settings();
    click('[data-guide-field=integration-token-access] button');
    const control = fixture.debugElement.query(By.directive(RateComponent)).componentInstance as RateComponent;
    control.valueChange.emit(0);
    render();
    expect(document.querySelector('.access-description')?.textContent).toContain('integration.access.write.description');
    expect(guideContexts.has('profile.integration-access')).toBe(true);
    owner.set('somebody-else');
    render();
    await ready();
    expect(guideContexts.has('profile.integration-access')).toBe(false);
    expect(store.dirty()).toBe(false);
  });
});
