import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { sessionModeInterceptor } from '@common/app/shared/core/http/interceptors/accounts/session-mode.interceptor';
import { sessionAuthInterceptor } from '@common/app/shared/core/http/interceptors/accounts/session-auth.interceptor';
import { anonymousLanding } from '@common/app/shared/core/common/demo-failover';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { connectivityInterceptor } from '@common/app/shared/core/http/interceptors/platform/connectivity.interceptor';
import { ApplicationConfig, inject, provideAppInitializer, provideBrowserGlobalErrorListeners } from '@angular/core';
import { type HttpInterceptorFn, provideHttpClient, withInterceptors, withXhr } from '@angular/common/http';
import { provideRouter, type Routes } from '@angular/router';
import { environment } from '@common/environments/environment';
import { ROUTE_CONFIG, type RouteMode } from '@common/app/shared/core/base/config';

export function createApplicationConfig(options: {
  routes: Routes;
  providers: ApplicationConfig['providers'];
  preloadAdapterMode: (mode: RouteMode, phase: 'entry' | 'workspace') => Promise<void>;
  interceptors?: HttpInterceptorFn[];
  warmup?: (session: SessionService) => void;
}) {
  const appConfig: ApplicationConfig = {
    providers: [
      ...options.providers,
      provideAppInitializer(initializeApplication),
      provideBrowserGlobalErrorListeners(),
      provideRouter(options.routes),
      provideHttpClient(withXhr(), withInterceptors([
        connectivityInterceptor,
        sessionModeInterceptor,
        sessionAuthInterceptor,
        ...(options.interceptors ?? [])
      ]))
    ]
  };

  function initializeApplication(): Promise<void> {
    const translations = inject(I18nService).initialize();
    void inject(DeploymentConfigurationService).initialize().catch(() => {
      // The root component observes the same load and reports initialization errors.
    });
    const session = inject(SessionService);
    options.warmup?.(session);
    return Promise.all([translations, session.ensureSession()]).then(() => undefined);
  }

  async function loadAppConfig(): Promise<ApplicationConfig> {
    const modes = new Set<RouteMode>([environment.activitiesDataSource]);
    for (const entry of ROUTE_CONFIG.entries) {
      if (entry.mode) modes.add(entry.mode);
      else if (entry.http) modes.add('http');
    }
    const phase = environment.activitiesDataSource === 'http' && anonymousLanding() ? 'entry' : 'workspace';
    await Promise.all([...modes].map(mode => options.preloadAdapterMode(mode, phase)));
    return appConfig;
  }

  return { appConfig, initializeApplication, loadAppConfig };
}
