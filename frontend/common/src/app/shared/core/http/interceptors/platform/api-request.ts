import { environment } from '../../../../../../environments/environment';
import { apiRequestBaseUrl } from '../../../../../../environments/api-base-url';

const apiBaseUrl = apiRequestBaseUrl(environment.apiBaseUrl);

function apiPaths(url: string): { path: string; base: string } | null {
  try {
    const origin = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI;
    const request = new URL(url, origin);
    const api = new URL(apiBaseUrl, origin);
    if (request.origin !== api.origin) return null;
    const path = api.pathname;
    let end = path.length;
    while (end && path[end - 1] === '/') end--;
    return { path: request.pathname, base: path.slice(0, end) };
  } catch { return null; }
}

export function isApiRequest(url: string): boolean {
  const paths = apiPaths(url);
  return !!paths && (paths.path === paths.base || paths.path.startsWith(`${paths.base}/`));
}

export function isSessionLoginRequest(url: string): boolean {
  const paths = apiPaths(url);
  return !!paths && paths.path === `${paths.base}/auth/session/login`;
}
