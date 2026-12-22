import { HelpCenterContentBuilder } from '../../builders/help/help-center-content.builder';
import type { ExplanationDialogModel } from '@fssrepository/myscoutee-components';
import { Inject, Injectable, InjectionToken, computed, effect, inject, signal, untracked } from '@angular/core';

import type { HelpCenterGuideFieldDto as GuideField, HelpCenterRevisionDto as GuideRevision } from '../../../contracts/content/content.interface';
import type { TourDialogModel, TourDialogStep } from '@fssrepository/myscoutee-components';

export interface GuideState { activeRevision: GuideRevision | null; guideFields: GuideField[]; }
import { I18nService } from '../localization/i18n.service';

export interface ExplanationGuideOptions {
  storageKey?: string;
  adaptFields?: (fields: GuideField[]) => GuideField[];
  dismissalScope?: 'context' | 'visit';
  isExplainableContext: (contextKey: string) => boolean;
  /** Visible overlays retain ownership when a background route mounts later. */
  contextPriority?: (contextKey: string | null) => number;
  introduction?: {
    contextKey: string;
    shouldOffer: () => boolean;
    onComplete: () => void;
  };
  loadState: (contextKey: string, language: string) => Promise<GuideState>;
}
export const EXPLANATION_GUIDE_OPTIONS = new InjectionToken<ExplanationGuideOptions>('Explanation guide options');

@Injectable({
  providedIn: 'root'
})
export class ExplanationGuideService {
  private readonly i18n = inject(I18nService);
  private readonly enabledRef = signal(true);
  private readonly currentContextRef = signal<string | null>(null);
  private readonly popupOpenRef = signal(false);
  private readonly tourVisibleRef = signal(false);
  private readonly popupModeRef = signal<'document' | 'tour'>('tour');
  private readonly stepIndexRef = signal(0);
  private readonly launcherDismissedRef = signal(false);
  private readonly loadingRef = signal(false);
  private readonly loadErrorRef = signal(false);
  private readonly noGuideRef = signal(false);
  private readonly visibleRevisionRef = signal<GuideRevision | null>(null);
  private readonly visibleGuideFieldsRef = signal<GuideField[]>([]);
  private readonly loadedContextRef = signal<string | null>(null);
  private readonly loadedLanguageRef = signal<string | null>(null);
  private readonly resolvedContextRef = signal<string | null>(null);
  private readonly contextStack: Array<{ contextKey: string | null; priority: number }> = [];
  private loadSerial = 0;
  private introductionOffered = false;
  private releaseIntroduction: (() => void) | null = null;

  readonly enabled = this.enabledRef.asReadonly();
  readonly currentContextKey = this.currentContextRef.asReadonly();
  readonly popupOpen = this.popupOpenRef.asReadonly();
  readonly popupMode = this.popupModeRef.asReadonly();
  readonly stepIndex = this.stepIndexRef.asReadonly();
  readonly loading = this.loadingRef.asReadonly();
  readonly loadError = this.loadErrorRef.asReadonly();
  readonly noGuide = this.noGuideRef.asReadonly();
  readonly visibleRevision = this.visibleRevisionRef.asReadonly();
  readonly visibleGuideFields = computed(() => {
    const fields = this.visibleGuideFieldsRef();
    return this.options.adaptFields?.(fields) ?? fields;
  });
  readonly hasVisiblePopup = computed(() => this.popupOpenRef() && !this.loadingRef()
    && (this.noGuideRef() || this.loadErrorRef() || (this.popupModeRef() === 'document'
      ? Boolean(this.visibleRevisionRef()) : this.tourVisibleRef())));
  readonly hasVisibleRevision = computed(() => Boolean(this.visibleRevisionRef()));
  readonly launcherVisible = computed(() => {
    const contextKey = this.currentContextRef();
    return this.enabledRef()
      && !this.launcherDismissedRef()
      && Boolean(contextKey && this.isExplainableContext(contextKey))
      && (this.resolvedContextRef() !== contextKey || this.hasVisibleRevision() || this.noGuideRef());
  });

  private readonly dialogFields = computed<TourDialogStep[]>(() => {
    this.i18n.revision();
    return this.visibleGuideFields().map(field => ({
      id: field.id, group: field.group, order: field.order,
      label: this.i18n.translate(`${field.i18nKey}.label`),
      description: this.i18n.translate(`${field.i18nKey}.description`)
    }));
  });
  readonly dialogModel = computed<TourDialogModel>(() => {
    this.i18n.revision();
    const text = (key: string) => this.i18n.translate(key);
    const revision = this.visibleRevisionRef();
    return {
      open: this.popupOpenRef(), loading: this.loadingRef(), loadError: this.loadErrorRef(),
      noGuide: this.noGuideRef(),
      contextKey: this.currentContextRef(), stepIndex: this.stepIndexRef(), fields: this.dialogFields(),
      content: revision ? { title: revision.title, sections: revision.sections.map(section => ({
        id: section.id, title: section.title, contentHtml: section.contentHtml, guideStepId: section.guideStepId
      })) } : null,
      labels: { heading: text('explanations'), close: text('close'), back: text('back'),
        next: text('next'), done: text('done'), empty: text('guide.empty.body'),
        errorTitle: text('guide.load.error.title'), errorBody: text('guide.load.error.body') },
      groups: Object.fromEntries(Object.entries({ menus: ['Menus', 'menu'], ratings: ['Ratings', 'star'],
        order: ['Order', 'sort'], view: ['View', 'view_module'], card: ['Card', 'credit_card'], popup: ['Popup', 'web_asset'] })
        .map(([id, [label, icon]]) => [id, { label: text(label), icon }]))
    };
  });

  readonly explanationModel = computed<ExplanationDialogModel>(() => {
    this.i18n.revision();
    const revision = this.visibleRevisionRef();
    return {
      open: this.popupOpenRef(), loading: !revision,
      zIndex: 23000, loadingLabel: this.i18n.translate('loading.explanation.content'),
      popup: { title: revision?.title, translateTitle: false,
        ariaLabel: revision?.title ?? this.i18n.translate('explanation.loading.aria'),
        size: 'wide', height: 'full', headerLayout: 'document', headerPalette: revision?.headerColor ?? 'slate',
        headerTitleTone: 'neutral', bodyLayout: 'fill', backdropTone: 'dim' },
      sections: revision?.sections.map(section => HelpCenterContentBuilder.dialogSection(section)) ?? []
    };
  });

  constructor(@Inject(EXPLANATION_GUIDE_OPTIONS) private readonly options: ExplanationGuideOptions) {
    this.enabledRef.set(this.readEnabledState());
    effect(() => {
      const contextKey = this.currentContextRef();
      const language = this.i18n.currentLanguage();
      const shouldRefresh = this.popupOpenRef()
        && this.resolvedContextRef() === contextKey
        && this.loadedLanguageRef() !== language
        && !this.loadingRef()
        && !this.loadErrorRef();
      if (contextKey && shouldRefresh) {
        this.visibleRevisionRef.set(null);
        this.visibleGuideFieldsRef.set([]);
        this.loadedContextRef.set(null);
        this.popupModeRef.set('tour');
        void this.loadForContext(contextKey, language);
      }
    });
  }

  // A null modal context temporarily hides the underlying surface's guide.
  registerContext(contextKey: string | null): () => void {
    // Registering is a command: internal guide signals must not become
    // dependencies of an effect that owns a popup's registration lifetime.
    return untracked(() => {
      if (this.releaseIntroduction) this.closePopup();
      const normalized = this.normalizeContextKey(contextKey);
      if (!normalized && contextKey !== null) {
        return () => undefined;
      }
      const registration = {
        contextKey: this.isExplainableContext(normalized) ? normalized : null,
        priority: this.options.contextPriority?.(contextKey === null ? null : normalized) ?? 0
      };
      this.contextStack.push(registration);
      this.selectCurrentContext();
      let registered = true;
      return () => untracked(() => {
        if (!registered) {
          return;
        }
        registered = false;
        const index = this.contextStack.lastIndexOf(registration);
        if (index >= 0) {
          this.contextStack.splice(index, 1);
        }
        this.selectCurrentContext();
      });
    });
  }

  private selectCurrentContext(): void {
    let top: (typeof this.contextStack)[number] | undefined;
    for (const registration of this.contextStack) {
      if (!top || registration.priority >= top.priority) top = registration;
    }
    this.setCurrentContext(top?.contextKey ?? null);
  }

  setEnabled(enabled: boolean): void {
    if (enabled) this.launcherDismissedRef.set(false);
    if (this.enabledRef() === enabled) {
      return;
    }
    this.enabledRef.set(enabled);
    if (!enabled) {
      this.closePopup();
    }
    this.writeEnabledState(enabled);
  }

  toggleEnabled(): void {
    this.setEnabled(!this.enabledRef());
  }

  openCurrent(): void {
    if (this.releaseIntroduction) this.closePopup();
    if (this.popupOpenRef()) {
      this.closePopup();
      return;
    }
    if (!this.launcherVisible()) {
      return;
    }

    const contextKey = this.currentContextRef();
    if (!contextKey || !this.isExplainableContext(contextKey)) {
      return;
    }

    const language = this.i18n.currentLanguage();
    this.noGuideRef.set(false);
    const hasCurrentLanguageRevision = this.loadedContextRef() === contextKey
      && this.loadedLanguageRef() === language
      && Boolean(this.visibleRevisionRef());
    this.stepIndexRef.set(0);
    this.popupModeRef.set(hasCurrentLanguageRevision && this.visibleRevisionRef()?.presentation === 'document' ? 'document' : 'tour');
    this.popupOpenRef.set(true);

    if (hasCurrentLanguageRevision) {
      return;
    }
    if (this.resolvedContextRef() === contextKey && this.loadedLanguageRef() === language && !this.visibleRevisionRef()) {
      this.showNoGuide();
      return;
    }
    void this.loadForContext(contextKey, language);
  }

  nextStep(): void {
    if (this.popupModeRef() !== 'tour' || !this.popupOpenRef()) return;
    this.stepIndexRef.update(step => step + 1);
  }

  // Opening requests a guide; the existing target resolver confirms visibility.
  setTourVisible(visible: boolean): void {
    this.tourVisibleRef.set(visible);
  }

  showNoGuide(): void {
    this.noGuideRef.set(true);
    this.popupModeRef.set('tour');
  }

  setStepIndex(step: number): void {
    if (this.popupModeRef() === 'tour' && this.popupOpenRef() && Number.isInteger(step) && step >= 0) {
      this.stepIndexRef.set(step);
    }
  }

  closePopup(): void {
    if (this.loadingRef()) {
      ++this.loadSerial;
      this.loadingRef.set(false);
    }
    this.popupOpenRef.set(false);
    this.tourVisibleRef.set(false);
    if (this.releaseIntroduction) {
      const release = this.releaseIntroduction;
      this.releaseIntroduction = null;
      if (this.loadedContextRef() === this.options.introduction?.contextKey) {
        this.options.introduction?.onComplete();
      }
      release();
    }
  }

  canOfferLauncherIntroduction(): boolean {
    return !this.introductionOffered && !this.popupOpenRef() && this.launcherVisible();
  }

  offerLauncherIntroduction(): void {
    if (!this.canOfferLauncherIntroduction()) return;
    this.introductionOffered = true;
    const introduction = this.options.introduction;
    if (!introduction || !introduction.shouldOffer()) return;
    const release = this.registerContext(introduction.contextKey);
    this.openCurrent();
    this.releaseIntroduction = release;
  }

  beginVisit(): void {
    this.launcherDismissedRef.set(false);
  }

  dismissLauncher(): void {
    this.launcherDismissedRef.set(true);
    this.closePopup();
  }

  private setCurrentContext(contextKey: string | null): void {
    if (this.currentContextRef() === contextKey) {
      return;
    }
    const guideWasOpen = this.popupOpenRef();
    this.currentContextRef.set(contextKey);
    ++this.loadSerial;
    this.loadingRef.set(false);
    this.loadErrorRef.set(false);
    this.noGuideRef.set(false);
    this.visibleRevisionRef.set(null);
    this.visibleGuideFieldsRef.set([]);
    this.loadedContextRef.set(null);
    this.loadedLanguageRef.set(null);
    this.resolvedContextRef.set(null);
    if (this.options.dismissalScope !== 'visit') this.launcherDismissedRef.set(false);

    if (!contextKey) {
      this.popupOpenRef.set(false);
      return;
    }
    if (guideWasOpen && this.enabledRef()) {
      this.popupModeRef.set('tour');
      void this.loadForContext(contextKey, this.i18n.currentLanguage());
    }
  }

  private async loadForContext(contextKey: string, language: string): Promise<void> {
    const serial = ++this.loadSerial;
    this.loadingRef.set(true);
    this.loadErrorRef.set(false);
    this.noGuideRef.set(false);
    try {
      const state = await this.options.loadState(contextKey, language);
      if (serial !== this.loadSerial || !this.enabledRef() || this.currentContextRef() !== contextKey) {
        return;
      }
      if (this.i18n.currentLanguage() !== language) {
        this.loadingRef.set(false);
        void this.loadForContext(contextKey, this.i18n.currentLanguage());
        return;
      }
      const revision = state.activeRevision ?? null;
      const fields = [...state.guideFields].sort((left, right) => left.order - right.order);
      const usableRevision = revision && fields.length ? revision : null;
      this.visibleRevisionRef.set(usableRevision);
      this.visibleGuideFieldsRef.set(usableRevision ? fields : []);
      this.loadedContextRef.set(usableRevision ? contextKey : null);
      this.loadedLanguageRef.set(language);
      this.resolvedContextRef.set(contextKey);
      this.loadingRef.set(false);
      if (!usableRevision) {
        this.showNoGuide();
      } else {
        this.popupModeRef.set(usableRevision.presentation === 'document' ? 'document' : 'tour');
        this.stepIndexRef.set(0);
      }
    } catch {
      if (serial === this.loadSerial) {
        this.loadingRef.set(false);
        this.loadErrorRef.set(true);
        this.popupModeRef.set('tour');
      }
    }
  }

  private normalizeContextKey(contextKey: string | null | undefined): string {
    return `${contextKey ?? ''}`.trim();
  }

  private isExplainableContext(contextKey: string): boolean {
    return this.options.isExplainableContext(contextKey);
  }

  private readEnabledState(): boolean {
    if (!this.options.storageKey || typeof localStorage === 'undefined') {
      return true;
    }
    try {
      const stored = localStorage.getItem(this.options.storageKey);
      return stored === null ? true : stored !== 'false';
    } catch {
      return true;
    }
  }

  private writeEnabledState(enabled: boolean): void {
    if (!this.options.storageKey || typeof localStorage === 'undefined') {
      return;
    }
    try {
      localStorage.setItem(this.options.storageKey, enabled ? 'true' : 'false');
    } catch {
      // Ignore unavailable storage; the guide still works for the current session.
    }
  }
}
