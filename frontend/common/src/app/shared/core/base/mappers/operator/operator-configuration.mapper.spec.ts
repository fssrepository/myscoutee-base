import {describe,it,expect} from 'vitest';
import {OperatorConfigurationMapper} from './operator-configuration.mapper';
describe('Selected operator configuration validation',()=>{
  const mapper = OperatorConfigurationMapper;
  const link = { provider: 'forum', label: 'Forum', url: 'https://community.example.test' };

  it('compares normalized address lists in order and ignores missing or duplicate values', () => {
    const addresses = [' Alpha@example.test ', null, 'beta@example.test', 'ALPHA@example.test'];
    expect(mapper.adminEmailInput(addresses)).toBe('alpha@example.test, beta@example.test');
    expect(mapper.adminEmailsEqual(addresses, 'alpha@example.test;BETA@example.test')).toBe(true);
    expect(mapper.adminEmailsEqual(addresses, 'beta@example.test,alpha@example.test')).toBe(false);
    expect(mapper.adminEmailsEqual(addresses, 'alpha@example.test')).toBe(false);
    expect(mapper.adminEmailsEqual(null, [])).toBe(true);
    expect(mapper.adminEmailValidationKey(['one,two@example.test'])).toBe('operator.configuration.admin.email.invalid');
  });

  it('keeps absent privacy settings optional but requires both fields once editing starts', () => {
    for (const absent of [undefined, null, {}, '']) {
      expect(mapper.privacyContact(absent)).toEqual({ configured: false, dataControllerName: '', privacyContactEmail: '' });
      expect(mapper.privacyContactValidationKey(absent)).toBeNull();
    }
    const contact = { privacyContactEmail: 'contact@example.test' };
    expect(mapper.privacyContactValidationKey(contact)).toBe('operator.configuration.privacy.contact.incomplete');
    expect(mapper.privacyContactValidationKey({ ...contact, dataControllerName: 'a'.repeat(160) })).toBeNull();
    expect(mapper.privacyContactValidationKey({ ...contact, dataControllerName: 'a'.repeat(161) }))
      .toBe('operator.configuration.privacy.controller.invalid');
  });

  it('skips incomplete stored links for display while reporting them to the editor', () => {
    const invalid = 'operator.configuration.social.link.invalid';
    expect(mapper.socialLinks(null)).toEqual([]);
    expect(mapper.socialLinksValidationKey(null)).toBe(invalid);
    for (const entry of [null, 'missing', { label: link.label, url: link.url }, { provider: link.provider, url: link.url },
      { provider: link.provider, label: link.label }]) {
      expect(mapper.socialLinks([entry, link])).toEqual(mapper.socialLinks([link]));
      expect(mapper.socialLinksValidationKey([entry, link])).toBe(invalid);
    }
  });

  it('keeps the first twelve valid links in order but rejects an oversized update', () => {
    const links = Array.from({ length: 13 }, (_, index) => ({
      provider: 'group-' + index, label: 'Group ' + index, url: link.url + '/' + index
    }));
    expect(mapper.socialLinksValidationKey(links.slice(0, 12))).toBeNull();
    expect(mapper.socialLinksValidationKey(links)).toBe('operator.configuration.social.link.too.many');
    expect(mapper.socialLinks(links).map(item => item.provider)).toEqual(links.slice(0, 12).map(item => item.provider));
  });

  it('rejects distinct providers claiming the same normalized URL and accepts equivalent duplicate entries', () => {
    const canonical = { ...link, url: 'https://COMMUNITY.example.test/' };
    expect(mapper.socialLinksValidationKey([link, canonical])).toBeNull();
    expect(mapper.socialLinksValidationKey([link, { ...canonical, provider: 'news' }]))
      .toBe('operator.configuration.social.provider.duplicate');
    expect(mapper.socialLinksEqual([link, canonical], [canonical])).toBe(true);
  });

  it('accepts HTTPS deployments and loopback development without retaining query or account information', () => {
    expect(mapper.integrationValidationKey({})).toBe('operator.configuration.integration.public.url.required');
    expect(mapper.publicBaseUrl(undefined)).toBe('');
    for (const url of ['https://operator.example.test/app', 'http://localhost:9000', 'http://[::1]:9001']) {
      expect(mapper.publicBaseUrl(' ' + url + '/// ')).toBe(url);
      expect(mapper.integrationValidationKey({ publicBaseUrl: url })).toBeNull();
    }
    for (const url of ['http://example.test', 'https://me@example.test', 'https://example.test?account=2',
      'https://example.test#account', 'invalid']) {
      expect(mapper.publicBaseUrl(url)).toBe('');
      expect(mapper.integrationValidationKey({ publicBaseUrl: url })).toBe('operator.configuration.integration.public.url.invalid');
    }
  });

it('normalizes and de-duplicates dedicated administrator emails', () => {
    expect(OperatorConfigurationMapper.adminEmails(
      ' Admin@Example.test, second@example.test\nadmin@example.test '
    )).toEqual([
      'admin@example.test',
      'second@example.test'
    ]);
  });
it('allows an empty authorization list and rejects malformed addresses', () => {
    expect(OperatorConfigurationMapper.adminEmailValidationKey('')).toBeNull();
    expect(
      OperatorConfigurationMapper.adminEmailValidationKey('not-an-email')
    ).toBe('operator.configuration.admin.email.invalid');
  });
it('limits the authorization list to 32 distinct addresses', () => {
    const emails = Array.from(
      { length: 33 },
      (_, index) => `admin-${index}@example.test`
    );
    expect(
      OperatorConfigurationMapper.adminEmailValidationKey(emails)
    ).toBe('operator.configuration.admin.email.too.many');
  });
it('normalizes a configured privacy contact', () => {
    expect(OperatorConfigurationMapper.privacyContact({
      configured: true,
      dataControllerName: '  Example Operator s.r.o.  ',
      privacyContactEmail: ' Privacy@Example.test '
    })).toEqual({
      configured: true,
      dataControllerName: 'Example Operator s.r.o.',
      privacyContactEmail: 'privacy@example.test'
    });
  });
it('allows a blank privacy contact and rejects partial or invalid values', () => {
    expect(OperatorConfigurationMapper.privacyContactValidationKey({
      dataControllerName: '',
      privacyContactEmail: ''
    })).toBeNull();
    expect(OperatorConfigurationMapper.privacyContactValidationKey({
      dataControllerName: 'Example Operator s.r.o.',
      privacyContactEmail: ''
    })).toBe('operator.configuration.privacy.contact.incomplete');
    expect(OperatorConfigurationMapper.privacyContactValidationKey({
      dataControllerName: 'Example Operator s.r.o.',
      privacyContactEmail: 'not-an-email'
    })).toBe('operator.configuration.privacy.email.invalid');
    expect(OperatorConfigurationMapper.privacyContactValidationKey({
      dataControllerName: 'Example\u0000Operator',
      privacyContactEmail: 'privacy@example.test'
    })).toBe('operator.configuration.privacy.controller.invalid');
  });
it('normalizes valid HTTPS social links and collapses exact duplicates', () => {
    const link = {
      provider: ' Community ',
      label: ' Community forum ',
      url: 'https://community.example.test',
      icon: ' forum ',
      handle: ' @community '
    };

    expect(OperatorConfigurationMapper.socialLinks([link, link])).toEqual([{
      provider: 'community',
      label: 'Community forum',
      url: 'https://community.example.test/',
      icon: 'forum',
      handle: '@community'
    }]);
    expect(
      OperatorConfigurationMapper.socialLinksValidationKey([link, link])
    ).toBeNull();
  });
it('rejects unsafe and conflicting social links', () => {
    expect(OperatorConfigurationMapper.socialLinksValidationKey([{
      provider: 'community',
      label: 'Community',
      url: 'http://community.example.test',
      icon: null,
      handle: null
    }])).toBe('operator.configuration.social.link.invalid');

    expect(OperatorConfigurationMapper.socialLinksValidationKey([
      {
        provider: 'community',
        label: 'Community',
        url: 'https://community.example.test/',
        icon: null,
        handle: null
      },
      {
        provider: 'community',
        label: 'Other community',
        url: 'https://other.example.test/',
        icon: null,
        handle: null
      }
    ])).toBe('operator.configuration.social.provider.duplicate');
  });
});
