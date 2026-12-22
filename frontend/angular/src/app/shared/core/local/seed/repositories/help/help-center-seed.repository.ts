import type { AppMemorySchema } from '../../../common/memory.schema';
import { HelpCenterSeed } from './help-seed';
import { application } from '../../../../../../../application';
import { HelpCenterContentBuilder } from '../../../../base/builders/help/help-center-content.builder';
import type { HelpCenterGuideFieldRecord } from '../../../source/entity/content/content.entity';
import { Injectable, inject } from '@angular/core';

import { APP_STATIC_DATA } from '../../../../common/app-static-data';
import { LocalMemoryDb } from '../../../../common/app.db';

import { SeedHelpCenterContentBuilder } from '../../builders/help/help-center-content-seed.builder';
import GUIDE_FIELDS_BY_PAGE from '../../data/help-center-guide-fields.json';

@Injectable({ providedIn: 'root' })
export class SeedHelpCenterRepository extends HelpCenterSeed<AppMemorySchema> {
  protected get content() { return HelpCenterContentBuilder; }
  protected get seedBuilder() { return SeedHelpCenterContentBuilder; }
  protected get catalog() { return APP_STATIC_DATA; }

  protected guideFields(): HelpCenterGuideFieldRecord[] {
    return Object.entries(GUIDE_FIELDS_BY_PAGE as Record<string, HelpCenterGuideFieldRecord[]>)
      .flatMap(([page, defaults]) => [...defaults, ...(application.guideFields ?? []).filter(field => field.screenKey === page)]
        .sort((a, b) => a.order - b.order));
  }

  protected readonly memoryDb = inject(LocalMemoryDb);
}
