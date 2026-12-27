// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configure } from './runtime/options.js';

configure({ activitiesDataSource: 'http', apiBaseUrl: '/api' }, { storagePrefix: 'react-operator-config' });
const { createServices } = await import('./runtime/platform');
const { default: Operator } = await import('./Operator');
const { OperatorConfigurationService } = await import('@shared/core/base/services/operator/operator-configuration.service');
const { DEFAULT_DEPLOYMENT_CONFIGURATION } = await import('@shared/core/contracts/platform/deployment-configuration.interface');
const { SeedOperatorConfigurationBuilder } = await import('@shared/core/local/seed/builders/operator/operator-configuration-seed.builder');

const initialMail = {
  revision: 3, enabled: true, credentialConfigured: true, providerId: 'mail',
  availableProviders: [{ id: 'mail', label: 'Mail' }, { id: 'other', label: 'Other' }],
  fromEmail: 'info@example.org', fromName: 'Info'
};
const initialTls = { capability: 'AVAILABLE', enabled: false, mode: 'AUTOMATIC', domain: '', contactEmail: '',
  autoRenew: true, certificateConfigured: false, updatedAt: null };
let root, host, services, mail, loadTls, loadConfig;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  services = createServices();
  const { configuration } = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION);
  configuration.firebase.authenticationCredentialConfigured = true;
  loadConfig = vi.spyOn(OperatorConfigurationService.prototype, 'loadConfiguration').mockResolvedValue(configuration);
  loadTls = vi.spyOn(OperatorConfigurationService.prototype, 'loadTlsConfiguration').mockResolvedValue(initialTls);
  mail = {
    load: vi.spyOn(services.email, 'load').mockResolvedValue(initialMail),
    save: vi.spyOn(services.email, 'save')
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  services.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(<Operator services={services} panel="configuration" t={key => key}/>));
  await act(async () => { await vi.dynamicImportSettled(); });
}
const find = selector => host.querySelector(selector);
const form = selector => find('form.card ' + selector);
const submit = () => act(async () => find('form.card').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
const section = name => [...host.querySelectorAll('fieldset')].find(field => field.querySelector('legend')?.textContent === 'operator.configuration.' + name);
const select = id => act(async () => find('[data-guide-item="' + id + '"]').click());
const type = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});

it('resets the credential on a provider change and commits one valid delivery revision at a time', async () => {
  const request = Promise.withResolvers();
  mail.save.mockReturnValueOnce(request.promise);
  await render();
  const save = form('button[type=submit]');
  const key = form('input[type=password]');
  expect(save.disabled).toBe(true);
  expect(key.placeholder).toBe('operator.email.credentialKept');
  await type(key, 'previous-draft');
  expect(save.disabled).toBe(false);
  await type(form('select'), 'other');
  expect(key.value).toBe('');
  expect(save.disabled).toBe(true);
  await submit();
  expect(mail.save).not.toHaveBeenCalled();
  await type(form('input[type=email]'), 'delivery@example.org');
  await type(form('input[type=text]'), 'Delivery');
  await type(key, 'replacement');
  await submit();
  expect(save.disabled).toBe(true);
  expect(form('select').disabled).toBe(true);
  await submit();
  expect(mail.save).toHaveBeenCalledExactlyOnceWith({
    expectedRevision: 3, enabled: true, providerId: 'other', credential: 'replacement',
    fromEmail: 'delivery@example.org', fromName: 'Delivery', clearCredential: false
  });
  const result = { ...initialMail, revision: 4, providerId: 'other', fromEmail: 'delivery@example.org', fromName: 'Delivery' };
  await act(async () => request.resolve(result));
  expect(key.value).toBe('');
  expect(form('[role=status]').textContent).toBe('operator.email.saved');
  expect(save.disabled).toBe(true);
  await act(async () => form('input[type=checkbox]').click());
  expect(form('[role=status]')).toBeNull();
  expect(form('input[type=password]')).toBeNull();
  mail.save.mockResolvedValueOnce({ ...result, enabled: false, revision: 5 });
  await submit();
  expect(mail.save).toHaveBeenLastCalledWith(expect.objectContaining({
    expectedRevision: 4, enabled: false, credential: '', clearCredential: false
  }));
  expect(form('button[type=submit]')).toBeNull();
});

it('retains the edited sender for retry without showing service errors or committing a failed draft', async () => {
  mail.save.mockRejectedValueOnce(new Error('private service details'))
    .mockResolvedValueOnce({ ...initialMail, revision: 4, fromName: 'Updated' });
  await render();
  await type(form('input[type=text]'), 'Updated');
  await submit();
  expect(form('[role=alert]').textContent).toBe('operator.email.failed');
  expect(form('input[type=text]').value).toBe('Updated');
  expect(form('button[type=submit]').disabled).toBe(false);
  await submit();
  expect(mail.save.mock.calls[1]).toEqual(mail.save.mock.calls[0]);
  expect(form('[role=alert]')).toBeNull();
  expect(form('[role=status]').textContent).toBe('operator.email.saved');
});

it('isolates mail and TLS loading failures from the other operator controls', async () => {
  mail.load.mockRejectedValueOnce(new Error('Cannot reach mail provider'));
  loadTls.mockRejectedValueOnce(new Error('Unavailable'));
  await render();
  expect(form('[role=alert]').textContent).toBe('operator.email.failed');
  expect(form('input')).toBeNull();
  expect(section('tls')).toBeUndefined();
  expect(section('branding').disabled).toBe(false);
  expect(section('admin')).toBeTruthy();
});

it('changes certificate mode, disables automatic renewal and discards private material when closing', async () => {
  await render();
  const tls = section('tls');
  const draft = services.operator.tlsConfigurationDraft;
  await act(async () => tls.querySelector('input[type=checkbox]').click());
  await type(tls.querySelector('input:not([type])'), 'server.example.org');
  await type(tls.querySelector('input[type=email]'), 'security@example.org');
  expect(draft()).toMatchObject({ enabled: true, mode: 'AUTOMATIC', autoRenew: true,
    domain: 'server.example.org', contactEmail: 'security@example.org' });
  await select('operator-configuration-tls-mode-manual');
  expect(tls.querySelector('input[type=email]')).toBeNull();
  const [certificate, privateKey] = tls.querySelectorAll('textarea');
  await type(certificate, 'test certificate');
  await type(privateKey, 'test private key');
  expect(draft()).toMatchObject({ mode: 'MANUAL', autoRenew: false, certificate: 'test certificate', privateKey: 'test private key' });
  await act(async () => root.render(null));
  expect(draft()).toMatchObject({ certificate: '', privateKey: '' });
});

it('only indicates a reusable certificate for the configured domain', async () => {
  const updatedAt = '2026-07-28T15:00:00.000Z';
  loadTls.mockResolvedValueOnce({ ...initialTls, enabled: true, mode: 'MANUAL', domain: 'server.example.org',
    autoRenew: false, certificateConfigured: true, updatedAt });
  await render();
  const tls = section('tls');
  const [certificate, privateKey] = tls.querySelectorAll('textarea');
  expect(tls.querySelector('small').textContent).toContain(services.i18n.formatLocalDateTime(updatedAt));
  expect(certificate.placeholder).toBe('operator.configuration.tls.credential.configured');
  expect(privateKey.value).toBe('');
  await type(tls.querySelector('input:not([type])'), 'other.example.org');
  expect(certificate.placeholder).toBe('operator.configuration.tls.certificate.placeholder');
  expect(privateKey.placeholder).toBe('operator.configuration.tls.private.key.placeholder');
});

it('allows branding edits but rejects a logo character outside the product name', async () => {
  await render();
  const branding = section('branding');
  const name = branding.querySelector('input[maxlength="80"]');
  const index = branding.querySelector('input[type=number]');
  await type(name, 'Demo');
  await type(index, '4');
  expect(index.getAttribute('aria-invalid')).toBe('true');
  expect(branding.querySelector('[role=alert]').textContent).toContain('branding.logo.character.index.invalid');
  await type(index, '3');
  expect(branding.querySelector('[role=alert]')).toBeNull();
  expect(services.operator.configurationDraft().branding).toMatchObject({ productName: 'Demo', logoCharacterIndex: 3 });
});

it('reports unavailable configuration controls without exposing editable settings', async () => {
  vi.spyOn(services, 'operatorControls').mockRejectedValueOnce(new Error('missing chunk'));
  await render();
  expect(loadConfig).toHaveBeenCalledOnce();
  expect(find('[role=alert]').textContent).toBe('content.load.error.title');
  expect(find('fieldset')).toBeNull();
  expect(mail.load).not.toHaveBeenCalled();
});

it('distinguishes existing Firebase credentials without showing them and clears test credentials on close', async () => {
  await render();
  const firebase = section('firebase.eyebrow');
  const [authentication, messaging] = firebase.querySelectorAll('textarea');
  expect(authentication.placeholder).toBe('operator.configuration.credential.registered');
  expect(messaging.placeholder).toBe('operator.configuration.credential.placeholder');
  expect(authentication.value).toBe('');
  await type(firebase.querySelector('input:not([type])'), 'sample-project');
  await type(authentication, 'authentication draft');
  await type(messaging, 'messaging draft');
  await type(firebase.querySelector('input[type=password]'), 'test destination');
  expect(services.operator.configurationDraft().firebase).toMatchObject({
    projectId: 'sample-project', authenticationCredential: 'authentication draft', messagingCredential: 'messaging draft'
  });
  expect(services.operator.configurationMessagingDestinationToken()).toBe('test destination');
  await act(async () => root.render(null));
  expect(services.operator.configurationDraft().firebase).toMatchObject({
    projectId: 'sample-project', authenticationCredential: '', messagingCredential: ''
  });
  expect(services.operator.configurationMessagingDestinationToken()).toBe('');
});

it('prevents saving an incomplete social link and removes the failed draft on request', async () => {
  await render();
  const social = section('social');
  await select('operator-add-social-link');
  await type(social.querySelector('input[maxlength="32"]'), 'community');
  const icon = social.querySelector('input[maxlength="64"]');
  await type(icon, 'star');
  await type(icon, '');
  expect(services.operator.configurationDraft().socialLinks).toMatchObject([{ provider: 'community', icon: null }]);
  expect(social.querySelector('[role=alert]').textContent).toBe('operator.configuration.social.link.invalid');
  expect(find('[data-guide-item="operator-save-social-links"]').disabled).toBe(true);
  await select('operator-remove-social-link-0');
  expect(social.querySelector('[role=alert]')).toBeNull();
  expect(services.operator.configurationDraft().socialLinks).toEqual([]);
});

it('validates admin and privacy entries through the deployed form models and normalizes addresses once', async () => {
  await render();
  // FormFlow defers preparation and control rendering to separate paint cycles.
  for (let phase = 0; phase < 2; phase++) {
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  }
  const emails = section('admin').querySelector('textarea');
  const save = find('[data-guide-item="operator-save-admin-emails"]');
  await type(emails, 'broken');
  expect(save.disabled).toBe(true);
  await type(emails, 'Admin@EXAMPLE.org, admin@example.org; second@example.org');
  expect(save.disabled).toBe(false);
  const [name, contact] = section('privacy.contact').querySelectorAll('input');
  await type(name, 'Community office');
  await type(contact, 'privacy@example.org');
  expect(services.operator.configurationDraft()).toMatchObject({
    adminEmails: ['admin@example.org', 'second@example.org'],
    privacyContact: { dataControllerName: 'Community office', privacyContactEmail: 'privacy@example.org' }
  });
  expect(services.operator.configuration().adminEmails).toEqual([]);
});

it('removes a logo from the draft and keeps integration and social link edits separate', async () => {
  const { configuration } = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION);
  configuration.branding.logoUrl = '/images/example-logo.png';
  loadConfig.mockResolvedValueOnce(configuration);
  await render();
  await act(async () => section('branding').querySelector('[data-guide-field="image-remove"]').click());
  expect(services.operator.configurationDraft().branding.logoUrl).toBe('');
  expect(services.operator.configuration().branding.logoUrl).toBe('/images/example-logo.png');
  const integration = section('integration');
  const url = integration.querySelector('input[type=url]');
  await type(url, '');
  expect(integration.textContent).toContain('operator.configuration.integration.public.url.required');
  await type(url, 'http://example.org/v1');
  expect(integration.textContent).toContain('operator.configuration.integration.public.url.invalid');
  await type(url, 'https://example.org/v1');
  expect(integration.querySelector('[role=alert]')).toBeNull();
  await select('operator-add-social-link');
  const social = section('social');
  const [provider, label, , handle, link] = social.querySelectorAll('input');
  await type(provider, 'community');
  await type(label, 'Community');
  await type(handle, 'my-handle');
  await type(link, 'https://example.org/community');
  expect(social.querySelector('[role=alert]')).toBeNull();
  await type(handle, '');
  await type(provider, '');
  expect(services.operator.configurationDraft()).toMatchObject({
    integration: { publicBaseUrl: 'https://example.org/v1' },
    socialLinks: [{ provider: '', handle: null, url: 'https://example.org/community' }]
  });
});

it.each([null, 'service.maintenance'])('shows capability-specific reasons for read-only configuration (%s)', async reason => {
  const { configuration } = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION);
  const unavailable = { capability: 'UNAVAILABLE', unavailableReason: reason };
  loadConfig.mockResolvedValueOnce({ ...configuration, ...unavailable });
  loadTls.mockResolvedValueOnce({ ...initialTls, ...unavailable });
  await render();
  expect(section('branding').disabled).toBe(true);
  expect(section('tls').disabled).toBe(true);
  expect(find('[role=alert]').textContent).toBe(reason || 'operator.configuration.backend.unavailable');
  expect(section('tls').querySelector('[role=alert]').textContent).toBe(reason || 'operator.configuration.tls.backend.unavailable');
});

it('shows the TLS test result both in the TLS section and in operator feedback', async () => {
  loadTls.mockResolvedValueOnce({ ...initialTls, enabled: true, domain: 'server.example.org', contactEmail: 'ops@example.org' });
  const test = vi.spyOn(OperatorConfigurationService.prototype, 'testTlsConfiguration')
    .mockResolvedValue({ message: 'tls.domain.valid', success: true });
  await render();
  await select('operator-test-tls-domain');
  expect(test).toHaveBeenCalledWith(expect.objectContaining({ kind: 'DOMAIN' }));
  expect(section('tls').querySelector('output').textContent).toBe('tls.domain.valid');
  expect(find('[role=status]').textContent).toBe('tls.domain.valid');
});

it('keeps authentication and messaging test responses distinct for the same configuration', async () => {
  const { configuration } = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION);
  configuration.firebase.authenticationCredentialConfigured = true;
  configuration.firebase.messagingCredentialConfigured = true;
  loadConfig.mockResolvedValueOnce(configuration);
  vi.spyOn(services.firebase, 'refreshFirebaseApp').mockResolvedValue(null);
  const test = vi.spyOn(OperatorConfigurationService.prototype, 'testConfiguration')
    .mockResolvedValueOnce({ success: true, message: 'auth.ready' })
    .mockResolvedValueOnce({ success: false, message: 'messaging.failed' });
  await render();
  const firebase = section('firebase.eyebrow');
  await type(firebase.querySelector('input[type=password]'), 'test-destination');
  await select('operator-test-authentication');
  await select('operator-test-messaging');
  expect(test.mock.calls.map(([request]) => request)).toEqual([
    { kind: 'FIREBASE_AUTHENTICATION' }, { kind: 'FIREBASE_MESSAGING', destinationToken: 'test-destination' }
  ]);
  expect([...firebase.querySelectorAll('output')].map(node => node.textContent)).toEqual(['auth.ready', 'messaging.failed']);
});

it('does not expose inputs or load mail if configuration fetching fails', async () => {
  loadConfig.mockRejectedValueOnce(new Error('Configuration not available'));
  await render();
  expect(find('[role=alert]').textContent).toBe('Configuration not available');
  expect(find('fieldset')).toBeNull();
  expect(mail.load).not.toHaveBeenCalled();
});

it.each(['resolved', 'failed'])('discards the previous panel’s %s email load after the operator reopens configuration', async state => {
  const request = Promise.withResolvers();
  mail.load.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ ...initialMail, fromName: 'Current sender' });
  await render();
  expect(mail.load).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  await render();
  expect(form('input[type=text]').value).toBe('Current sender');
  await act(async () => {
    if (state === 'resolved') request.resolve(initialMail);
    else request.reject(new Error('Previous sender unavailable'));
  });
  expect(form('input[type=text]').value).toBe('Current sender');
  expect(form('[role=alert]')).toBeNull();
});

it.each(['resolved', 'failed'])('ignores a %s configuration module load after moving to updates', async state => {
  const request = Promise.withResolvers();
  const actual = await services.operatorControls();
  vi.spyOn(services, 'operatorControls').mockReturnValueOnce(request.promise);
  vi.spyOn(services.operator, 'loadDeploymentUpdate').mockResolvedValue();
  await render();
  expect(find('fieldset')).toBeNull();
  await act(async () => root.render(<Operator services={services} panel="updates" t={key => key}/>));
  await act(async () => {
    if (state === 'resolved') request.resolve(actual);
    else request.reject(new Error('Previous controls unavailable'));
  });
  expect(find('[data-guide-surface="operator.updates"]')).not.toBeNull();
  expect(find('[role=alert]')).toBeNull();
  expect(mail.load).not.toHaveBeenCalled();
});

it('accepts a legacy configuration without a logo index and stores an explicit replacement', async () => {
  const { configuration } = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION);
  delete configuration.branding.logoCharacterIndex;
  loadConfig.mockResolvedValueOnce(configuration);
  await render();
  const index = section('branding').querySelector('input[type=number]');
  expect(index.value).toBe('');
  await type(index, '1');
  expect(services.operator.configurationDraft().branding.logoCharacterIndex).toBe(1);
  expect(index.getAttribute('aria-invalid')).toBe('false');
});
