// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signal } from './runtime/reactive';
import { PrivacyPolicyService } from '@shared/core/base/services/help/privacy-policy.service';
import { acceptedEntry, recordEntry, DocumentContent, DocumentPanel } from './Documents';

const contactText = '{{deployment.privacy.contactDetails}}{{deployment.privacy.deletionEmailRoute}}';
const revision = {
  id: 'privacy', version: 3, summary: 'Policy', sections: [
    { id: 'overview', title: 'Overview', contentHtml: '<p>Before {{deployment.privacy.unknown}} after</p>' },
    { id: 'contact', title: 'Contact details', contentHtml: contactText }
  ]
};
const translations = {
  'privacy.document.loading': 'Loading privacy content',
  'privacy.document.unavailable.title': 'Privacy is not available',
  'privacy.document.unavailable.description': 'Please try again later.',
  'deployment.privacy.contact.not.published': 'No privacy contact has been published.',
  'document.terms.description': 'Review the terms for {productName}.'
};
const t = (key, values) => (translations[key] ?? key).replace('{productName}', values?.productName ?? '');
let root, host, services;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  services = {
    deployment: { branding: signal({ productName: 'Community Hub' }), privacyContact: signal(null) },
    help: { preload: vi.fn() }
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const panel = (kind = 'privacy') => act(async () => root.render(<DocumentPanel {...{ kind, services, t }}/>));
const accordion = () => [...host.querySelectorAll('button[aria-expanded]')];

it.each(['Keep children safe.', 'Other guidance'])(
  'displays the child safety heading and lead once, preserving a distinct summary (%s)', async blurb => {
    const section = {
      id: 'child-safety', title: 'Child safety', blurb,
      contentHtml: '<p>Keep children safe.</p><p>Tell a trusted adult.</p>'
    };
    const terms = { ...revision, summary: 'Terms', sections: [section] };
    await act(async () => root.render(<DocumentContent services={services} revision={terms} kind="terms" t={t}/>));
    expect(host.textContent.match(/Child safety/g)).toHaveLength(1);
    expect(host.textContent.match(/Keep children safe\./g)).toHaveLength(1);
    expect(host.textContent).toContain(blurb);
    expect(host.textContent).toContain('Tell a trusted adult.');
  }
);

it('replaces the public loading status as soon as the requested revision arrives', async () => {
  const request = Promise.withResolvers();
  services.help.preload.mockReturnValue(request.promise);
  await panel();
  expect(host.querySelector('[role=status]').textContent).toContain('Loading privacy content');
  expect(services.help.preload).toHaveBeenCalledExactlyOnceWith('privacy');
  await act(async () => request.resolve({ activeRevision: revision }));
  expect(host.querySelector('[role=status]')).toBeNull();
  expect(host.querySelector('h2').textContent).toContain('Policy v3');
  expect(host.textContent).toContain('Before  after');
  expect(host.innerHTML).not.toContain('{{');
});

it.each(['absent', 'failed'])('reports localized unavailability when the policy is %s', async mode => {
  if (mode === 'absent') services.help.preload.mockResolvedValue({ activeRevision: null });
  else services.help.preload.mockRejectedValue(new Error('transport'));
  await panel();
  expect(host.querySelector('[role=status]')).toBeNull();
  const alert = host.querySelector('[role=alert]');
  expect(alert.textContent).toContain('Privacy is not available');
  expect(alert.textContent).toContain('Please try again later.');
  expect(host.querySelector('article')).toBeNull();
});

it('does not show a previous document or overwrite newer content during a route change', async () => {
  const request = Promise.withResolvers();
  services.help.preload.mockResolvedValueOnce({ activeRevision: revision })
    .mockReturnValueOnce(request.promise)
    .mockResolvedValueOnce({ activeRevision: { ...revision, summary: 'Current help' } });
  await panel();
  expect(host.textContent).toContain('Policy');
  await panel('terms');
  expect(host.textContent).not.toContain('Policy');
  expect(host.querySelector('[role=status]').textContent).toContain('terms.document.loading');
  await panel('help');
  await act(async () => request.resolve({ activeRevision: { ...revision, summary: 'Late terms' } }));
  expect(host.textContent).toContain('Current help');
  expect(host.textContent).not.toContain('Late terms');
});

it('keeps the selected accordion row and refreshes translated, escaped operator contact details', async () => {
  const show = translate => act(() => root.render(<DocumentContent {...{ services, revision }} t={translate}/>));
  show(t);
  const contact = accordion()[1];
  act(() => contact.click());
  expect(host.textContent).toContain('No privacy contact has been published.');
  expect(host.querySelector('a[href^="mailto:"]')).toBeNull();
  show(key => key === 'deployment.privacy.contact.not.published' ? 'Nincs közzétett elérhetőség.' : key);
  expect(accordion()[1]).toBe(contact);
  expect(contact.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain('Nincs közzétett elérhetőség.');
  act(() => services.deployment.privacyContact.set({
    configured: true, dataControllerName: '<Demo & Company>', privacyContactEmail: 'PRIVACY@EXAMPLE.TEST'
  }));
  expect(host.textContent).toContain('<Demo & Company>');
  expect(host.querySelector('demo')).toBeNull();
  expect(host.querySelectorAll('a[href="mailto:privacy@example.test"]')).toHaveLength(2);
  expect(accordion()[1]).toBe(contact);
  expect(host.textContent).not.toContain('Nincs közzétett elérhetőség.');
});

it.each(['', 'document.terms.description'])('interpolates the current deployment in the terms description (%s)', async description => {
  services.help.preload.mockResolvedValue({ activeRevision: { ...revision, summary: 'Terms', description } });
  await panel('terms');
  expect(host.textContent).toContain('Review the terms for Community Hub.');
  act(() => services.deployment.branding.set({ productName: 'Local Club' }));
  expect(host.textContent).toContain('Review the terms for Local Club.');
  expect(services.help.preload).toHaveBeenCalledOnce();
});

const consent = { revisionId: revision.id, revisionVersion: revision.version };
const submit = () => act(async () => host.querySelector('button.primary').click());

async function openConsent() {
  const close = vi.fn();
  const user = { id: 'server-profile-id' };
  const save = vi.fn().mockResolvedValue(consent);
  services.session = { identity: signal('firebase-session-1'), activeUserId: signal('firebase-uid') };
  services.users = { peekCurrentUser: signal(user) };
  services.privacy = {
    loadConsent: vi.fn().mockResolvedValue(null), saveConsent: save,
    optionalPrivacySectionIds: PrivacyPolicyService.prototype.optionalPrivacySectionIds,
    isPrivacyConsentCurrent: PrivacyPolicyService.prototype.isPrivacyConsentCurrent
  };
  await act(async () => root.render(<DocumentPanel kind="privacy" initial={revision} required
    {...{ services, user, close, t }}/>));
  return { close, save };
}

it('records consent for the hydrated server profile when its ID differs from the authentication UID', async () => {
  const { close, save } = await openConsent();
  expect(services.privacy.loadConsent).toHaveBeenCalledExactlyOnceWith('server-profile-id', revision.id, revision.version);
  await submit();
  expect(save).toHaveBeenCalledExactlyOnceWith({
    userId: 'server-profile-id', revisionId: revision.id, revisionVersion: revision.version,
    source: 'settings', approvedOptionalSectionIds: []
  });
  expect(close).toHaveBeenCalledOnce();
});

it.each(['session', 'profile'])('blocks stale consent both before and after submission when the %s changes', async change => {
  const { close, save } = await openConsent();
  const owner = change === 'session' ? services.session.identity : services.users.peekCurrentUser;
  const original = owner();
  const next = change === 'session' ? 'firebase-session-2' : { id: 'different-member' };
  owner.set(next);
  await submit();
  expect(save).not.toHaveBeenCalled();
  owner.set(original);
  const write = Promise.withResolvers();
  save.mockReturnValueOnce(write.promise);
  await submit();
  expect(save).toHaveBeenCalledOnce();
  owner.set(next);
  await act(async () => write.resolve(consent));
  expect(close).not.toHaveBeenCalled();
});

it('reports a mismatched revision, allows retry and ignores a result after the panel has closed', async () => {
  const { close, save } = await openConsent();
  save.mockResolvedValueOnce({ ...consent, revisionVersion: revision.version - 1 });
  await submit();
  expect(host.querySelector('[role=alert]').textContent).toBe('privacy.preferences.save.error');
  expect(close).not.toHaveBeenCalled();
  const write = Promise.withResolvers();
  save.mockReturnValueOnce(write.promise);
  await submit();
  expect(save).toHaveBeenCalledTimes(2);
  expect(host.querySelector('button.primary').disabled).toBe(true);
  await act(async () => root.render(null));
  await act(async () => write.resolve(consent));
  expect(close).not.toHaveBeenCalled();
});

it('requires a new decision when stored consent is malformed and bounds the recovered audit history', () => {
  const keys = { entryConsent: 'broken-entry', entryConsentAudit: 'broken-audit' };
  const privacy = { revisionKey: () => 'privacy:v3', saveEntryOptionalApprovals: vi.fn() };
  try {
    localStorage.setItem(keys.entryConsent, '{');
    localStorage.setItem(keys.entryConsentAudit, '{');
    expect(acceptedEntry({ keys, privacy }, revision)).toBe(false);
    recordEntry({ keys, privacy }, revision, true, []);
    expect(acceptedEntry({ keys, privacy }, revision)).toBe(true);
    expect(JSON.parse(localStorage.getItem(keys.entryConsentAudit))).toMatchObject([{ action: 'accepted' }]);
    localStorage.setItem(keys.entryConsentAudit, JSON.stringify(Array.from({ length: 100 }, (_, id) => ({ id }))));
    recordEntry({ keys, privacy }, revision, false, []);
    const audit = JSON.parse(localStorage.getItem(keys.entryConsentAudit));
    expect(audit).toHaveLength(100);
    expect(audit[0]).toEqual({ id: 1 });
    expect(audit.at(-1)).toMatchObject({ action: 'rejected', source: 'entry' });
    expect(acceptedEntry({ keys, privacy }, revision)).toBe(false);
  } finally {
    localStorage.removeItem(keys.entryConsent);
    localStorage.removeItem(keys.entryConsentAudit);
  }
});

it('keeps list items available even when a seeded help illustration is malformed or points outside the help folder', async () => {
  const contentHtml = '<img alt="missing"><img src="plain.png">' +
    '<img src="data:image/gif;base64,R0lG#lazy-src=%ZZ">' +
    '<img src="placeholder.png" data-lazy-src="help-seeded-image:example">';
  const section = { id: 'help', title: 'Help', points: ['One', 'Two'], details: ['Three'], contentHtml };
  services.imageUrls = { resolveSourceUrl: vi.fn(() => 'assets/private/example.png') };
  services.help.preload.mockResolvedValue({ activeRevision: { ...revision, sections: [section] } });
  await panel('help');
  expect([...host.querySelectorAll('li')].map(node => node.textContent)).toEqual(['One', 'Two', 'Three']);
  expect(services.imageUrls.resolveSourceUrl).toHaveBeenCalledExactlyOnceWith('help-seeded-image:example');
  expect(host.querySelector('img[data-lazy-src]').getAttribute('src')).toBe('placeholder.png');
  expect(host.querySelector('img[alt=missing]').getAttribute('loading')).toBe('lazy');
  expect(host.querySelector('img[src="plain.png"]').getAttribute('loading')).toBe('lazy');
  act(() => accordion()[0].click());
  expect(accordion()[0].getAttribute('aria-expanded')).toBe('false');
});

it('ignores a stale consent read after switching to help and a late save failure after changing profiles', async () => {
  const { close, save } = await openConsent();
  const write = Promise.withResolvers();
  save.mockReturnValueOnce(write.promise);
  await submit();
  const next = { id: 'new-owner' };
  services.users.peekCurrentUser.set(next);
  const read = Promise.withResolvers();
  services.privacy.loadConsent.mockReturnValueOnce(read.promise);
  await act(async () => root.render(<DocumentPanel kind="privacy" initial={revision} required
    user={next} {...{ services, close, t }}/>));
  await act(async () => write.reject(new Error('old profile')));
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('[role=status]')).toBeTruthy();
  services.help.preload.mockResolvedValue({ activeRevision: { ...revision, summary: 'Help' } });
  await panel('help');
  await act(async () => read.resolve(consent));
  expect(host.querySelector('h2').textContent).toContain('Help');
  expect(host.querySelector('button.primary')).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it('rejects edits to optional preferences while a save is in progress', async () => {
  const onChange = vi.fn();
  const optionalRevision = { ...revision, sections: [{ ...revision.sections[0], optional: true }] };
  const render = disabled => act(async () => root.render(<DocumentContent revision={optionalRevision} selected={['overview', 'other']}
    {...{ services, t, onChange, disabled }}/>));
  await render(true);
  await act(async () => host.querySelector('button[aria-pressed]').click());
  expect(onChange).not.toHaveBeenCalled();
  await render(false);
  await act(async () => host.querySelector('button[aria-pressed]').click());
  expect(onChange).toHaveBeenCalledExactlyOnceWith(['other']);
});

it('keeps the active public page when an earlier document request fails after navigation', async () => {
  const request = Promise.withResolvers();
  services.help.preload.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ activeRevision: revision });
  await panel('terms');
  await panel('privacy');
  await act(async () => request.reject(new Error('old terms failed')));
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('h2').textContent).toContain('Policy v3');
});
