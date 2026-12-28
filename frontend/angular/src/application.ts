import '@common/app/shared/core/common/native-container';
import type { Injector, Type } from '@angular/core';
import type { ActivatedRoute, ParamMap, Router } from '@angular/router';
import type { AppMenuItem, PopupModel } from '@fssrepository/myscoutee-components';
import type { HelpCenterGuideFieldRecord } from '@common/app/shared/core/local/source/entity/content/content.entity';
import { environment, useEnvironment } from '@common/environments/environment';

export interface MemberPage {
  menu: AppMenuItem;
  component: Type<unknown>;
  popup(params: ParamMap, router: Router, route: ActivatedRoute): PopupModel;
}

export interface ApplicationOptions {
  storagePrefix: string;
  packageVersion: string;
  catalogVersion: string;
  seedVersion: string;
  loadMemberPages?: () => Promise<readonly MemberPage[]>;
  tables?: Record<string, (stored: unknown, fallback: unknown) => unknown>;
  seed?: (injector: Injector) => Promise<void>;
  locales?: Record<string, string>;
  landingLanguage?: (path: string) => string | undefined;
  demo?: {
    homePath: string;
    userIds: () => Promise<Map<string, string>>;
    useLocal: () => void;
  };
  preloadDemo?: () => Promise<unknown>;
  guideFields?: readonly HelpCenterGuideFieldRecord[];
}

export const application: ApplicationOptions = {
  storagePrefix: 'myscoutee',
  packageVersion: '0.0.0',
  catalogVersion: '0.0.0',
  seedVersion: '0.0.0'
};

// Configure the page before failover chooses a transport and storage keys are evaluated.
export function configureApplication(mode: typeof environment, options: ApplicationOptions): void {
  useEnvironment(mode);
  Object.assign(application, options);
}

export async function startApplication(mode: typeof environment, options: ApplicationOptions): Promise<void> {
  configureApplication(mode, {
    preloadDemo: () => Promise.all([
      import('@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service'),
      import('@common/app/shared/core/base/adapter-loaders').then(module => module.preloadAdapterMode('local'))
    ]),
    ...options
  });
  const { bootstrap } = await import('./bootstrap');
  return bootstrap({
    app: () => import('./app/app').then(module => module.App),
    config: () => import('./app/app.config').then(module => module.loadAppConfig()),
    demo: () => import('@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service')
      .then(module => module.SeedDemoBootstrapService)
  });
}
