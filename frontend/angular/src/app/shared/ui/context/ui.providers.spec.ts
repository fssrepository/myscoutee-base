import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { environment } from '@common/environments/environment';
import { ADAPTER_MODE_LOADERS } from '@common/app/shared/core/base/adapter-loaders';
import { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { LANDING_EXPLANATION_GUIDE } from '@common/app/shared/core/base/services/help/landing-explanation-guide';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { SeedDemoBootstrapService } from '@common/app/shared/core/local/seed/services/platform/demo-bootstrap.service';
import { DEMO_SELECTOR } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { POPUP_ADAPTER, POPUP_ADAPTERS } from './popup-adapter-loaders';
import { SHARED_UI_PROVIDERS } from './ui.providers';

describe('Shared Angular UI providers', () => {
  const mode = environment.activitiesDataSource;
  afterEach(() => {
    environment.activitiesDataSource = mode;
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
  });

  function configure() {
    const loadExplanationState = vi.fn().mockResolvedValue({ activeRevision: null, guideFields: [] });
    const seed = { ensureDemoSelectorReady: vi.fn(), ensureUserReady: vi.fn() };
    const users = { localModeEnabled: environment.activitiesDataSource === 'local' };
    const language = signal('hu');
    TestBed.configureTestingModule({ providers: [
      ...SHARED_UI_PROVIDERS,
      { provide: UsersService, useValue: users },
      { provide: SeedDemoBootstrapService, useValue: seed },
      { provide: HelpCenterService, useValue: { loadExplanationState } },
      { provide: I18nService, useValue: { currentLanguage: language, revision: signal(0), translate: (key: string) => key } }
    ] });
    return { users, seed, loadExplanationState, language };
  }

  it.each(['local', 'http'] as const)('loads the selector together with the configured %s transport', async active => {
    environment.activitiesDataSource = active;
    const { users, seed } = configure();
    const transport = vi.spyOn(ADAPTER_MODE_LOADERS, active);
    const selector = TestBed.inject(DEMO_SELECTOR);
    expect(selector.users).toBe(users);
    const person = { id: 'alice', name: 'Alice', initials: 'A', city: 'Vienna', gender: 'woman' as const };
    expect(selector.isNewProfile(person)).toBe(false);
    expect(selector.isNewProfile({ ...person, name: '  ' })).toBe(true);
    expect(transport).not.toHaveBeenCalled();
    const component = await selector.loadComponent();
    expect(transport).toHaveBeenCalledOnce();
    const adapters = TestBed.inject(POPUP_ADAPTERS);
    expect(component).toBe((await adapters.load(POPUP_ADAPTER.DEMO_BOOTSTRAP_SELECTOR)).DemoBootstrapSelectorComponent);
    expect(await selector.seed()).toBe(seed);
  });

  it('resolves application setup independently of the demo selector transport', async () => {
    configure();
    const adapters = TestBed.inject(POPUP_ADAPTERS);
    const module = await adapters.load(POPUP_ADAPTER.APP_SETUP);
    const setup = await import('../components/app-setup-popup/app-setup-popup.component');
    expect(module.AppSetupPopupComponent).toBe(setup.AppSetupPopupComponent);
    expect(await adapters.load(POPUP_ADAPTER.APP_SETUP)).toBe(module);
  });

  it('loads landing and member guides in their own contexts and keeps a visit dismissal local to landing', async () => {
    const { loadExplanationState, language } = configure();
    const landing = TestBed.inject(LANDING_EXPLANATION_GUIDE);
    const member = TestBed.inject(ExplanationGuideService);
    const releaseEntry = landing.registerContext('landing.entry');
    const releaseHome = member.registerContext('home');
    landing.openCurrent();
    await Promise.resolve();
    expect(loadExplanationState).toHaveBeenCalledExactlyOnceWith('landing.entry', 'hu');
    expect(landing.noGuide()).toBe(true);
    landing.dismissLauncher();
    expect(landing.launcherVisible()).toBe(false);
    expect(member.launcherVisible()).toBe(true);
    language.set('en');
    member.openCurrent();
    await Promise.resolve();
    expect(loadExplanationState).toHaveBeenLastCalledWith('home', 'en');
    expect(member.popupOpen()).toBe(true);
    expect(landing.popupOpen()).toBe(false);
    releaseEntry();
    releaseHome();
  });
});
