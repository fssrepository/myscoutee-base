import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_STORAGE_KEYS } from '../../../core/common/storage-scope';
import { myScouteeGuideOptions } from './guide-options';

describe('Guide availability at entry', () => {
  const surfaces = [
    { key: 'home', owner: 'route', enabled: true, label: 'Home', order: 1, icon: 'home' },
    { key: 'profile', owner: 'popup', enabled: true, label: 'Profile', order: 2, icon: 'person' },
    { key: 'hidden', owner: 'route', enabled: false, label: 'Hidden', order: 3, icon: 'settings' }
  ] as const;
  const options = () => myScouteeGuideOptions({ loadState: vi.fn(), dismissalScope: 'visit' }, surfaces);
  const seen = APP_STORAGE_KEYS.explanationGuideIntroductionSeen;
  const consent = APP_STORAGE_KEYS.entryConsent;

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem(seen);
    localStorage.removeItem(consent);
  });

  it('gives the one-step introduction priority over popups and inactive routes', () => {
    const guide = options();
    expect(guide.isExplainableContext('home')).toBe(true);
    expect(guide.isExplainableContext('hidden')).toBe(false);
    expect(guide.isExplainableContext('unknown')).toBe(false);
    expect(guide.contextPriority?.('landing.guide')).toBe(2);
    expect(guide.contextPriority?.('profile')).toBe(1);
    expect(guide.contextPriority?.(null)).toBe(1);
    expect(guide.contextPriority?.('home')).toBe(0);
  });

  it('remembers completion across visits and honors an already recorded consent independently', () => {
    const introduction = options().introduction!;
    expect(introduction.shouldOffer()).toBe(true);
    introduction.onComplete();
    expect(localStorage.getItem(seen)).toBe('true');
    expect(options().introduction?.shouldOffer()).toBe(false);
    localStorage.removeItem(seen);
    localStorage.setItem(consent, 'accepted');
    expect(options().introduction?.shouldOffer()).toBe(false);
  });

  it('keeps the introduction usable when the browser does not allow persistent storage', () => {
    vi.stubGlobal('localStorage', undefined);
    const introduction = options().introduction!;
    expect(introduction.shouldOffer()).toBe(true);
    expect(() => introduction.onComplete()).not.toThrow();
  });
});
