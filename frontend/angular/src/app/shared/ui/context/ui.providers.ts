import { POPUP_ADAPTER, POPUP_ADAPTERS } from './popup-adapter-loaders';
import { INTERACTION_PROVIDERS } from './interaction.providers';
import { DEMO_SELECTOR, type DemoSelectorServices } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { environment } from '@common/environments/environment';
import { preloadAdapterMode, TRANSPORT_ADAPTERS } from '@common/app/shared/core/base/adapter-loaders';
import { LANDING_EXPLANATION_GUIDE } from '@common/app/shared/core/base/services/help/landing-explanation-guide';
import { APP_STATIC_DATA } from '@common/app/shared/core/common/app-static-data';
import { SESSION_KEYS, LOCAL_DEPLOYMENT_READER, DEVICE_DATABASE, ROUTE_ADAPTERS, CALL_TRANSPORT } from '@common/app/shared/core/base/application-services';
import { AppMemoryDb, LocalMemoryDb } from '@common/app/shared/core/common/app.db';
import { ChatsService } from '@common/app/shared/core/base/services/chat/chats.service';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { EXPLANATION_GUIDE_OPTIONS } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { inject, Injector } from '@angular/core';
import { UI_IMAGE_URLS } from '@fssrepository/myscoutee-components';
import { MYSCOUTEE_IMAGE_URLS } from '@common/app/shared/core/common/image-urls';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { APP_STORAGE_KEYS } from '@common/app/shared/core/common/storage-scope';
import { myScouteeGuideOptions } from '@common/app/shared/ui/components/explanation-popup/guide-options';
export const SHARED_UI_PROVIDERS=[
  { provide: DEMO_SELECTOR, useFactory: (): DemoSelectorServices => {
    const injector = inject(Injector);
    const popups = inject(POPUP_ADAPTERS);
    return {
      users: inject(UsersService),
      isNewProfile: user => !user.name.trim(),
      async loadComponent() {
        const [module] = await Promise.all([
          popups.load(POPUP_ADAPTER.DEMO_BOOTSTRAP_SELECTOR),
          preloadAdapterMode(environment.activitiesDataSource)
        ]);
        return module.DemoBootstrapSelectorComponent;
      },
      async seed() {
        const { SeedDemoBootstrapService } = await import('@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service');
        return injector.get(SeedDemoBootstrapService);
      }
    };
  } },
  { provide: LOCAL_DEPLOYMENT_READER, useFactory: () => {
    const injector = inject(Injector);
    return async () => {
      const { LocalDeploymentConfigurationRepository } = await import('@common/app/shared/core/local/source/repositories/platform/deployment-configuration.repository');
      return injector.get(LocalDeploymentConfigurationRepository).readPublicConfiguration();
    };
  } },
  { provide: SESSION_KEYS, useExisting: AppMemoryDb },
  { provide: DEVICE_DATABASE, useExisting: LocalMemoryDb },
  { provide: ROUTE_ADAPTERS, useExisting: TRANSPORT_ADAPTERS },
  { provide: CALL_TRANSPORT, useExisting: ChatsService },
  ...INTERACTION_PROVIDERS,
  { provide: LANDING_EXPLANATION_GUIDE, useFactory: () => {
    const help = inject(HelpCenterService);
    return new ExplanationGuideService(myScouteeGuideOptions({
      dismissalScope: 'visit',
      loadState: (context, language) => help.loadExplanationState(context, language)
    }, APP_STATIC_DATA.explainableSurfaces));
  } },
  { provide: UI_IMAGE_URLS, useValue: MYSCOUTEE_IMAGE_URLS },
  {
    provide: EXPLANATION_GUIDE_OPTIONS,
    useFactory: () => {
      const help = inject(HelpCenterService);
      return myScouteeGuideOptions({
        storageKey: APP_STORAGE_KEYS.explanationGuideEnabled,
        loadState: (context, language) => help.loadExplanationState(context, language)
      }, APP_STATIC_DATA.explainableSurfaces);
    }
  }
];
export default SHARED_UI_PROVIDERS;
