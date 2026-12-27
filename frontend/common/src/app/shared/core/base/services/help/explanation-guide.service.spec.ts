import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { I18nService } from '../localization/i18n.service';
import { ExplanationGuideService, type ExplanationGuideOptions, type GuideState } from './explanation-guide.service';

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

describe('Guide availability, navigation and refresh', () => {
  function guideState(title = 'Home', presentation: 'tour' | 'document' = 'tour'): GuideState {
    return {
      activeRevision: {
        id: 'help', lang: 'en', languageLabel: 'English', version: 1, title, presentation, headerColor: 'blue',
        summary: '', description: '', active: true,
        sections: [{
          id: 'intro', title: 'Welcome', blurb: 'Intro', icon: 'help', contentHtml: '<p>Hello</p>', guideStepId: 'first'
        }],
        createdAtIso: '', createdByUserId: '', updatedAtIso: '', updatedByUserId: ''
      },
      guideFields: ['second', 'first'].map((id, index) => ({
        id, order: 2 - index, screenKey: 'home', group: 'menus', i18nKey: 'guide.' + id
      }))
    };
  }

  function setup(options: Partial<ExplanationGuideOptions> = {}) {
    const currentLanguage = signal('en');
    const revision = signal(0);
    const loadState = vi.fn<ExplanationGuideOptions['loadState']>().mockResolvedValue(guideState());
    TestBed.configureTestingModule({ providers: [{ provide: I18nService, useValue: {
      currentLanguage, revision, translate: (key: string) => currentLanguage() + '/' + key
    } }] });
    const guide = TestBed.runInInjectionContext(() => new ExplanationGuideService({
      isExplainableContext: key => ['home', 'profile', 'popup', 'intro'].includes(key),
      loadState, ...options
    }));
    return { guide, currentLanguage, revision, loadState };
  }

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('respects a context that was withdrawn between showing the launcher and pressing it', () => {
    const available = new Set(['home']);
    const {guide, loadState} = setup({isExplainableContext: key => available.has(key)});
    guide.registerContext('home');
    expect(guide.launcherVisible()).toBe(true);
    available.clear();
    guide.openCurrent();
    expect(guide.popupOpen()).toBe(false);
    expect(loadState).not.toHaveBeenCalled();
  });

  it('retains the page context when no introduction is offered and keeps unsaved preferences for this visit', () => {
    const {guide, loadState} = setup();
    guide.registerContext('profile');
    guide.offerLauncherIntroduction();
    expect(guide.currentContextKey()).toBe('profile');
    expect(guide.popupOpen()).toBe(false);
    expect(loadState).not.toHaveBeenCalled();
    guide.toggleEnabled();
    expect(guide.launcherVisible()).toBe(false);
    guide.toggleEnabled();
    expect(guide.launcherVisible()).toBe(true);
  });

  it('lets the topmost overlay take precedence over a later route and restores its predecessor on release', async () => {
    const { guide, loadState } = setup({ contextPriority: key => key === null ? 3 : key === 'popup' ? 2 : 1 });
    guide.openCurrent();
    expect(loadState).not.toHaveBeenCalled();
    const home = guide.registerContext(' home ');
    const popup = guide.registerContext('popup');
    const profile = guide.registerContext('profile');
    guide.registerContext('  ')();
    expect(guide.currentContextKey()).toBe('popup');
    guide.openCurrent();
    await Promise.resolve();
    expect(loadState).toHaveBeenLastCalledWith('popup', 'en');
    const hide = guide.registerContext(null);
    expect(guide.popupOpen()).toBe(false);
    expect(guide.launcherVisible()).toBe(false);
    hide();
    hide();
    expect(guide.currentContextKey()).toBe('popup');
    popup();
    expect(guide.currentContextKey()).toBe('profile');
    profile();
    expect(guide.currentContextKey()).toBe('home');
    const unsupported = guide.registerContext('unsupported');
    expect(guide.launcherVisible()).toBe(false);
    unsupported();
    home();
    expect(guide.currentContextKey()).toBeNull();
  });

  it('keeps the newest registration of the same guide alive when an older overlay closes twice', () => {
    const { guide } = setup();
    const previous = guide.registerContext('home');
    const profile = guide.registerContext('profile');
    const latest = guide.registerContext('home');
    previous();
    previous();
    expect(guide.currentContextKey()).toBe('home');
    latest();
    expect(guide.currentContextKey()).toBe('profile');
    profile();
    expect(guide.currentContextKey()).toBeNull();
  });

  it('sorts translated tour fields, tracks target visibility and restarts a cached tour from step zero', async () => {
    const { guide, loadState } = setup();
    guide.registerContext('home');
    guide.openCurrent();
    expect(guide.loading()).toBe(true);
    expect(guide.hasVisiblePopup()).toBe(false);
    await Promise.resolve();
    expect(guide.dialogModel()).toMatchObject({
      open: true, contextKey: 'home', content: { title: 'Home', sections: [{ id: 'intro', guideStepId: 'first' }] },
      fields: [{ id: 'first', label: 'en/guide.first.label' }, { id: 'second', description: 'en/guide.second.description' }]
    });
    expect(guide.hasVisiblePopup()).toBe(false);
    guide.setTourVisible(true);
    expect(guide.hasVisiblePopup()).toBe(true);
    guide.nextStep();
    guide.setStepIndex(-1);
    guide.setStepIndex(0.5);
    expect(guide.stepIndex()).toBe(1);
    guide.setStepIndex(0);
    guide.nextStep();
    guide.openCurrent();
    expect(guide.hasVisiblePopup()).toBe(false);
    guide.setStepIndex(5);
    guide.nextStep();
    expect(guide.stepIndex()).toBe(1);
    guide.openCurrent();
    expect(guide.stepIndex()).toBe(0);
    expect(loadState).toHaveBeenCalledOnce();
  });

  it('renders document guides separately and refreshes the open document on language change', async () => {
    const { guide, loadState, currentLanguage } = setup();
    loadState.mockResolvedValueOnce(guideState('Home', 'document')).mockResolvedValueOnce(guideState('Kezdőlap', 'document'));
    guide.registerContext('home');
    guide.openCurrent();
    expect(guide.explanationModel()).toMatchObject({ loading: true, sections: [] });
    await Promise.resolve();
    expect(guide.popupMode()).toBe('document');
    expect(guide.hasVisiblePopup()).toBe(true);
    expect(guide.explanationModel()).toMatchObject({
      loading: false, popup: { title: 'Home', headerPalette: 'blue' }, sections: [{ title: 'Welcome', html: '<p>Hello</p>' }]
    });
    guide.nextStep();
    guide.setStepIndex(3);
    expect(guide.stepIndex()).toBe(0);
    guide.closePopup();
    guide.openCurrent();
    expect(guide.popupMode()).toBe('document');
    expect(loadState).toHaveBeenCalledOnce();
    currentLanguage.set('hu');
    TestBed.tick();
    await Promise.resolve();
    expect(loadState).toHaveBeenLastCalledWith('home', 'hu');
    expect(guide.explanationModel().popup.title).toBe('Kezdőlap');
  });

  it('discards the previous language when it finishes loading after a language switch', async () => {
    const { guide, currentLanguage, loadState } = setup();
    loadState.mockResolvedValueOnce(guideState('Old')).mockResolvedValueOnce(guideState('New'));
    guide.registerContext('home');
    guide.openCurrent();
    currentLanguage.set('hu');
    await Promise.resolve();
    await Promise.resolve();
    expect(loadState.mock.calls).toEqual([['home', 'en'], ['home', 'hu']]);
    expect(guide.visibleRevision()?.title).toBe('New');
  });

  it('does not replace a newer overlay or reopen a dismissed popup with a stale load result', async () => {
    const { guide, loadState } = setup();
    let fail!: (error: Error) => void;
    loadState.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    guide.registerContext('home');
    guide.openCurrent();
    const release = guide.registerContext('popup');
    await Promise.resolve();
    expect(loadState).toHaveBeenLastCalledWith('popup', 'en');
    fail(new Error('stale'));
    await Promise.resolve();
    expect(guide.loadError()).toBe(false);
    expect(guide.hasVisibleRevision()).toBe(true);
    release();
    expect(guide.loading()).toBe(true);
    guide.closePopup();
    await Promise.resolve();
    expect(guide.loading()).toBe(false);
    expect(guide.hasVisibleRevision()).toBe(false);
    expect(guide.popupOpen()).toBe(false);
  });

  it('retries failed loads and caches the absence of a usable guide until the context changes', async () => {
    const { guide, loadState } = setup();
    loadState.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...guideState(), guideFields: [] });
    guide.registerContext('home');
    guide.openCurrent();
    await Promise.resolve();
    expect(guide.dialogModel()).toMatchObject({ loadError: true, loading: false, content: null });
    expect(guide.hasVisiblePopup()).toBe(true);
    guide.closePopup();
    guide.openCurrent();
    await Promise.resolve();
    expect(guide.noGuide()).toBe(true);
    expect(guide.loadError()).toBe(false);
    expect(guide.hasVisiblePopup()).toBe(true);
    guide.closePopup();
    guide.openCurrent();
    expect(guide.noGuide()).toBe(true);
    expect(loadState).toHaveBeenCalledTimes(2);
    guide.registerContext('profile');
    await Promise.resolve();
    expect(guide.noGuide()).toBe(false);
    expect(guide.hasVisibleRevision()).toBe(true);
  });

  it('offers the introduction once and restores the original context after completion', async () => {
    const onComplete = vi.fn();
    const { guide, loadState } = setup({ introduction: { contextKey: 'intro', shouldOffer: () => true, onComplete } });
    guide.registerContext('home');
    expect(guide.canOfferLauncherIntroduction()).toBe(true);
    guide.offerLauncherIntroduction();
    expect(guide.currentContextKey()).toBe('intro');
    await Promise.resolve();
    guide.openCurrent();
    expect(onComplete).toHaveBeenCalledOnce();
    expect(guide.currentContextKey()).toBe('home');
    expect(loadState).toHaveBeenLastCalledWith('home', 'en');
    guide.closePopup();
    guide.offerLauncherIntroduction();
    expect(guide.canOfferLauncherIntroduction()).toBe(false);
    expect(loadState).toHaveBeenCalledTimes(2);
  });

  it('does not record an interrupted introduction as completed', async () => {
    const onComplete = vi.fn();
    const { guide } = setup({ introduction: { contextKey: 'intro', shouldOffer: () => true, onComplete } });
    guide.registerContext('home');
    guide.offerLauncherIntroduction();
    guide.registerContext('profile');
    await Promise.resolve();
    expect(onComplete).not.toHaveBeenCalled();
    expect(guide.currentContextKey()).toBe('profile');
    expect(guide.popupOpen()).toBe(false);
  });

  it('persists enablement and distinguishes visit-scoped dismissal from disabling the guide', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => 'false', setItem });
    const { guide } = setup({ storageKey: 'guide', dismissalScope: 'visit' });
    guide.registerContext('home');
    expect(guide.enabled()).toBe(false);
    guide.toggleEnabled();
    expect(setItem).toHaveBeenCalledWith('guide', 'true');
    guide.openCurrent();
    await Promise.resolve();
    guide.dismissLauncher();
    guide.registerContext('profile');
    expect(guide.popupOpen()).toBe(false);
    expect(guide.launcherVisible()).toBe(false);
    guide.beginVisit();
    expect(guide.launcherVisible()).toBe(true);
    guide.openCurrent();
    guide.setEnabled(false);
    expect(guide.popupOpen()).toBe(false);
    expect(setItem).toHaveBeenCalledWith('guide', 'false');
    guide.setEnabled(false);
    expect(setItem).toHaveBeenCalledTimes(2);
  });

  it('keeps preferences in memory if the browser blocks storage and resets dismissal on a new context', () => {
    const unavailable = () => { throw new Error('denied'); };
    vi.stubGlobal('localStorage', { getItem: unavailable, setItem: unavailable });
    const { guide } = setup({ storageKey: 'guide' });
    expect(guide.enabled()).toBe(true);
    guide.toggleEnabled();
    expect(guide.enabled()).toBe(false);
    guide.toggleEnabled();
    guide.registerContext('home');
    guide.dismissLauncher();
    expect(guide.launcherVisible()).toBe(false);
    guide.registerContext('popup');
    expect(guide.launcherVisible()).toBe(true);
  });
});
