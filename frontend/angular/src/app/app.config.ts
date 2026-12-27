import { createApplicationConfig } from './application-config';
import { routes } from './app.routes';
import { SHARED_UI_PROVIDERS } from './shared/ui/context/ui.providers';
import { preloadAdapterMode } from '@common/app/shared/core/base/adapter-loaders';

export const { appConfig, initializeApplication, loadAppConfig } = createApplicationConfig({
  routes,
  providers: SHARED_UI_PROVIDERS,
  preloadAdapterMode
});
