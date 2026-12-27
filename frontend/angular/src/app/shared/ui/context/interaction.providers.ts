import { inject, provideEnvironmentInitializer } from '@angular/core';
import {
  DIALOG_TEXT, GUIDE_CONTEXT, OverlayNavigationStore, provideUiTranslations,
  UI_BRANDING, UI_IMAGE_UPLOAD
} from '@fssrepository/myscoutee-components';
import { ACTIVE_PROFILE, FIREBASE_DEPLOYMENT } from '@common/app/shared/core/base/application-services';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { MediaService } from '@common/app/shared/core/base/services/media/media.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';

export const INTERACTION_PROVIDERS = [
  // Register popup history before the router installs its popstate listener.
  provideEnvironmentInitializer(() => { inject(OverlayNavigationStore); }),
  provideUiTranslations(I18nService),
  { provide: GUIDE_CONTEXT, useExisting: ExplanationGuideService },
  { provide: DIALOG_TEXT, useFactory: () => {
    const i18n = inject(I18nService);
    return (value: string) => { i18n.revision(); return i18n.translate(value); };
  } },
  { provide: ACTIVE_PROFILE, useExisting: UserProfileStore },
  { provide: FIREBASE_DEPLOYMENT, useExisting: DeploymentConfigurationService },
  { provide: UI_BRANDING, useFactory: () => inject(DeploymentConfigurationService).branding },
  { provide: UI_IMAGE_UPLOAD, useExisting: MediaService }
];
