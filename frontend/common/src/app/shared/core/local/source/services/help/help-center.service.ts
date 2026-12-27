import { HelpDocuments } from './help-documents';
import { Injectable, inject } from '@platform/runtime';

import { APP_STATIC_DATA } from '../../../../common/app-static-data';

import { HelpCenterContentBuilder } from '../../../../base/builders/help/help-center-content.builder';

import { LocalHelpCenterRepository } from '../../repositories/help/help-center.repository';

@Injectable({ providedIn: 'root' })
export class LocalHelpCenterService extends HelpDocuments {
  protected get content() { return HelpCenterContentBuilder; }
  protected get catalog() { return APP_STATIC_DATA; }

  protected readonly helpCenterRepository = inject(LocalHelpCenterRepository);

  protected requestContentLang(lang: string | null | undefined): string {
    const explicit = this.supportedContentLang(lang);
    if (explicit) {
      return explicit;
    }
    return this.supportedContentLang(this.browserLanguage()) || 'en';
  }
}
