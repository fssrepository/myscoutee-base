import { TestBed } from '@platform/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nService } from '../../../../base/services/localization/i18n.service';
import { LocalMemoryDb } from '../../../../common/app.db';
import users from '../../data/users.json';
import { SeedDemoBootstrapService } from './demo-bootstrap.service';

describe('Demo selector and account readiness', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('rejects a stale account after bootstrap without preventing a new selection', async () => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('indexedDB', undefined);
    TestBed.configureTestingModule({ providers: [
      { provide: I18nService, useValue: {
        currentLanguage: () => 'en', ensureLanguageLoaded: async () => {}, translateForLanguage: (key: string) => key
      } }
    ] });
    const demo = TestBed.inject(SeedDemoBootstrapService);
    const db = TestBed.inject(LocalMemoryDb);
    const progress = vi.fn();
    await expect(demo.ensureUserReady('removed-account', 'member', progress)).rejects.toThrow('Demo user not found.');
    expect(progress).not.toHaveBeenCalled();
    const seeded = db.read();
    expect(seeded.users.ids).toContain(users[0].id);
    await demo.ensureUserReady(users[0].id, 'member', progress);
    expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: 'sessionReady', percent: 100 }));
    expect(db.read()).toBe(seeded);
  });
});
