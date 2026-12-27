import { HttpErrorResponse, HttpHeaders, HttpRequest, HttpResponse } from '@platform/http';
import { firstValueFrom, of, throwError } from 'rxjs';
import { backendUnavailable, reportBackendReadiness } from '../../../common/backend-connectivity';
import { connectivityInterceptor } from './connectivity.interceptor';

describe('WebView releases on existing API responses', () => {
  const checkAppUpdate = vi.fn();
  const agent = (value: string) => vi.stubGlobal('navigator', { userAgent: value });

  beforeEach(() => {
    checkAppUpdate.mockReset();
    vi.stubGlobal('MyScouteeNativeAuth', { checkAppUpdate });
    agent('MyScouteeMobile/Android MyScouteeBuild/apk/3');
  });

  afterEach(() => {
    delete window.myscouteeAvailableBuild;
    vi.unstubAllGlobals();
  });

  async function receive(url: string, value?: string) {
    const headers = value ? new HttpHeaders({ 'X-MyScoutee-Mobile-Build': value }) : new HttpHeaders();
    const response = new HttpResponse({ headers, body: { id: 'existing' } });
    const next = vi.fn(() => of(response));
    const request = new HttpRequest('GET', url);
    expect(await firstValueFrom(connectivityInterceptor(request, next))).toBe(response);
    expect(next).toHaveBeenCalledExactlyOnceWith(request);
  }

  it('uses the first normal response with a new build, even without the landing page', async () => {
    await receive('/api/auth/me', 'apk/4');
    expect(window.myscouteeAvailableBuild).toBe('apk/4');
    await receive('/api/deployment/configuration', 'apk/4');
    expect(checkAppUpdate).toHaveBeenCalledTimes(1);
    await receive('/api/activities', 'apk/10');
    await receive('/api/auth/me', 'apk/4');
    expect(window.myscouteeAvailableBuild).toBe('apk/10');
    expect(checkAppUpdate).toHaveBeenCalledTimes(2);
  });

  it('ignores normal browsers, unrelated origins, absent, old and malformed hints', async () => {
    for (const hint of [undefined, 'apk/2', 'apk/3', 'huawei/5', 'play/5', 'ios/5', 'apk/09', 'apk/4?url=x']) {
      await receive('/api/deployment/configuration', hint);
    }
    await receive('https://outside.invalid/api/auth/me', 'apk/5');
    await receive('/assets/other', 'apk/5');
    agent('Safari');
    await receive('/api/auth/me', 'apk/5');
    expect(checkAppUpdate).not.toHaveBeenCalled();
    expect(window.myscouteeAvailableBuild).toBeUndefined();
  });

  it('keeps API responses working if the native bridge is missing or fails', async () => {
    agent('MyScouteeMobile/iOS MyScouteeBuild/ios/1');
    checkAppUpdate.mockImplementationOnce(() => { throw new Error('detached'); });
    await receive('/api/deployment/configuration', 'ios/2');
    expect(window.myscouteeAvailableBuild).toBeUndefined();
    await receive('/api/auth/me', 'ios/2');
    expect(window.myscouteeAvailableBuild).toBe('ios/2');
    vi.stubGlobal('MyScouteeNativeAuth', undefined);
    await receive('/api/auth/me', 'ios/3');
    expect(checkAppUpdate).toHaveBeenCalledTimes(2);
  });
});

describe('API write connectivity', () => {
  afterEach(() => reportBackendReadiness(true));

  it('propagates a failed write once, preserving the outage until a server response arrives', async () => {
    reportBackendReadiness(true);
    const request = new HttpRequest('POST', '/api/profile', { name: 'Updated' });
    const unavailable = new HttpErrorResponse({ status: 503 });
    const next = vi.fn(() => throwError(() => unavailable));
    const pending = connectivityInterceptor(request, next);
    expect(next).not.toHaveBeenCalled();
    await expect(firstValueFrom(pending)).rejects.toBe(unavailable);
    expect(next).toHaveBeenCalledExactlyOnceWith(request);
    expect(backendUnavailable()).toBe(true);
    const clientError = new Error('cancelled locally');
    await expect(firstValueFrom(connectivityInterceptor(request, () => throwError(() => clientError))))
      .rejects.toBe(clientError);
    expect(backendUnavailable()).toBe(true);
    const denied = new HttpErrorResponse({ status: 403 });
    await expect(firstValueFrom(connectivityInterceptor(request, () => throwError(() => denied))))
      .rejects.toBe(denied);
    expect(backendUnavailable()).toBe(false);
  });

  it('leaves the status unchanged for a sent event until the write receives an HTTP response', async () => {
    const request = new HttpRequest('PUT', '/api/profile', { name: 'Updated' });
    const unavailable = new HttpErrorResponse({ status: 502 });
    await expect(firstValueFrom(connectivityInterceptor(request, () => throwError(() => unavailable))))
      .rejects.toBe(unavailable);
    const sent = { type: 0 as const };
    const accepted = new HttpResponse({ status: 202 });
    const seen: boolean[] = [];
    connectivityInterceptor(request, () => of(sent, accepted)).subscribe(() => seen.push(backendUnavailable()));
    expect(seen).toEqual([true, false]);
  });
});
