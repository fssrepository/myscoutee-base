import { apiRequestBaseUrl, configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import { describe, expect, it, vi } from 'vitest';
import { isApiRequest, isSessionLoginRequest } from './api-request';

describe('API and session login request boundaries', () => {
  it.each(['/api', '/api/', '/api/chat?next=/auth/session/login', '/api/auth/session/login/'])(
    'keeps %s inside the API without treating it as the login endpoint', path => {
      expect(isApiRequest(path)).toBe(true);
      expect(isSessionLoginRequest(path)).toBe(false);
    });

  it.each(['https://outside.invalid/api/auth/session/login', '/api-other/auth/session/login',
    '/api/../auth/session/login', 'https://[broken'])('rejects %s', url => {
    expect(isApiRequest(url)).toBe(false);
    expect(isSessionLoginRequest(url)).toBe(false);
  });

  it('accepts a same-origin login with search parameters and a fragment', () => {
    const url = new URL('/api/auth/session/login?mode=http#top', document.baseURI).href;
    expect(isApiRequest(url)).toBe(true);
    expect(isSessionLoginRequest(url)).toBe(true);
  });

  it('recognizes relative API paths without a browser document while rejecting foreign origins', () => {
    try {
      vi.stubGlobal('document', undefined);
      expect(isApiRequest('/api/users')).toBe(true);
      expect(isSessionLoginRequest('/api/auth/session/login')).toBe(true);
      expect(isSessionLoginRequest('https://outside.invalid/api/auth/session/login')).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('API prefix configuration', () => {
  it.each([undefined, null])('defaults to the same API prefix when the runtime omits its URL (%s)', value => {
    expect(configuredApiBaseUrl(value)).toBe('/api');
    expect(apiRequestBaseUrl(value)).toBe('/api');
  });

  it('preserves a root-mounted transport while keeping blank input out of the request classifier', () => {
    expect(configuredApiBaseUrl('')).toBe('');
    expect(apiRequestBaseUrl('')).toBe('/api');
    expect(apiRequestBaseUrl('   ')).toBe('/api');
    expect(apiRequestBaseUrl(' https://example.test/gateway/ ')).toBe('https://example.test/gateway/');
    expect(configuredApiBaseUrl('/custom')).toBe('/custom');
  });
});
