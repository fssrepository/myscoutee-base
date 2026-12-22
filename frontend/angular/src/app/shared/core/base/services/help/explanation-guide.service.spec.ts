import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { I18nService } from '../localization/i18n.service';
import { ExplanationGuideService, type GuideState } from './explanation-guide.service';

describe('application guide fields', () => {
  it('updates both the tour and its visible fields without changing the saved guide', async () => {
    TestBed.configureTestingModule({ providers: [{ provide: I18nService, useValue: {
      currentLanguage: signal('en'), revision: signal(1), translate: (key: string) => key
    } }] });
    const compact = signal(false);
    const saved: GuideState = {
      activeRevision: {
        id: 'help', lang: 'en', languageLabel: 'English', version: 1, title: 'Help',
        summary: '', description: '', sections: [], active: true,
        createdAtIso: '', createdByUserId: '', updatedAtIso: '', updatedByUserId: ''
      },
      guideFields: ['first', 'second'].map((id, order) => ({
        id, order, screenKey: 'landing.home', group: 'menu', i18nKey: id
      }))
    };
    const loadState = vi.fn(async () => saved);
    const guide = TestBed.runInInjectionContext(() => new ExplanationGuideService({
      isExplainableContext: () => true, loadState,
      adaptFields: fields => compact() ? fields.slice(0, 1) : fields
    }));
    const unregister = guide.registerContext('landing.home');
    guide.openCurrent();
    await Promise.resolve();
    expect(guide.visibleGuideFields()).toEqual(saved.guideFields);
    compact.set(true);
    expect(guide.dialogModel().fields.map(field => field.id)).toEqual(['first']);
    expect(guide.visibleGuideFields().map(field => field.id)).toEqual(['first']);
    expect(saved.guideFields).toHaveLength(2);
    expect(loadState).toHaveBeenCalledOnce();
    unregister();
  });
});
