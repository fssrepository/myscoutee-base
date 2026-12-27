import { Injectable, inject } from '@platform/runtime';

import { SeedHelpCenterRepository } from '../../repositories/help/help-center-seed.repository';
import { I18nService } from '../../../../base/services/localization/i18n.service';

export abstract class StaticContentSeed {
  protected abstract readonly helpCenter: Pick<SeedHelpCenterRepository, 'seedDefaults'>;
  private readonly i18n = inject(I18nService);

  async ensureReady(): Promise<void> {
    await this.helpCenter.seedDefaults(this.i18n.currentLanguage());
  }
}

@Injectable({ providedIn: 'root' })
export class SeedStaticContentService extends StaticContentSeed {
  protected readonly helpCenter = inject(SeedHelpCenterRepository);
}
