import { HttpInterceptorFn, HttpResponse, HttpErrorResponse } from '@platform/http';
import { defer, finalize, tap } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import { reportBackendStatus } from '../../../common/backend-connectivity';
import { trackDemoWrite } from '../../../common/demo-failover';

declare global {
  interface Window {
    myscouteeAvailableBuild?: string;
  }
}

// A frame cannot supply the native notification text, destination or build.
// Both WebViews read the hint back from the trusted top-level document.
function reportMobileBuild(response: HttpResponse<unknown>): void {
  if (!response.ok || !window.MyScouteeNativeAuth?.checkAppUpdate) return;
  const hint = response.headers.get('X-MyScoutee-Mobile-Build');
  if (!hint || !/^(apk|play|huawei|ios)\/[1-9]\d{0,9}$/.test(hint)) return;
  const [channel, build] = hint.split('/');
  const installed = navigator.userAgent.match(/ MyScouteeBuild\/(apk|play|huawei|ios)\/([1-9]\d{0,9})$/);
  if (!installed || installed[1] !== channel || Number(build) <= Number(installed[2])) return;
  const previous = window.myscouteeAvailableBuild;
  if (previous && Number(previous.split('/')[1]) >= Number(build)) return;
  window.myscouteeAvailableBuild = hint;
  try {
    window.MyScouteeNativeAuth.checkAppUpdate();
  } catch {
    // A detached WebView must never fail the original API call.
    delete window.myscouteeAvailableBuild;
  }
}

// Observe API connectivity and guard dev-trial writes. Never retry/replay.
export const connectivityInterceptor: HttpInterceptorFn = (request, next) => {
  const api = new URL(configuredApiBaseUrl(environment.apiBaseUrl), document.baseURI);
  const url = new URL(request.url, document.baseURI);
  if (url.origin !== api.origin || !(url.pathname === api.pathname || url.pathname.startsWith(api.pathname.replace(/\/$/, '') + '/'))) return next(request);
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  return defer(() => {
    if (write) trackDemoWrite(true);
    return next(request).pipe(
      tap({
        next: event => {
          if (!(event instanceof HttpResponse)) return;
          reportBackendStatus(event.status);
          reportMobileBuild(event);
        },
        error: error => { if (error instanceof HttpErrorResponse) reportBackendStatus(error.status); }
      }),
      finalize(() => { if (write) trackDemoWrite(false); })
    );
  });
};
