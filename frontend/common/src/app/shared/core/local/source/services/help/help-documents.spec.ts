import type { HelpCenterDocumentKind, HelpCenterRevisionDto } from '../../../../contracts/content/content.interface';
import { I18nService } from '../../../../base/services/localization/i18n.service';
import { SeedHelpCenterRepository } from '../../../seed/repositories/help/help-center-seed.repository';
import { SeedHelpCenterContentBuilder } from '../../../seed/builders/help/help-center-content-seed.builder';
import { TestBed } from '@platform/testing';
import { LocalMemoryDb } from '../../../../common/app.db';
import { RouteDelayService } from '../../../../base/services/platform/route-delay.service';
import type { HelpCenterAuditRecord, HelpCenterRevisionRecord, HelpCenterSectionRecord, HelpCenterTable } from '../../entity/content/content.entity';
import { LocalHelpCenterService } from './help-center.service';
import { LocalHelpCenterRepository } from '../../repositories/help/help-center.repository';
import { LocalHelpCenterMapper } from '../../mappers/help/help-center.mapper';

const created = '2026-03-16T08:30:00Z';
const section = (id: string, patch: Partial<HelpCenterSectionRecord> = {}): HelpCenterSectionRecord => ({
  id, icon: '', title: id, blurb: '', contentHtml: '<p>Text</p>', ...patch
});
const revision = (id: string, patch: Partial<HelpCenterRevisionRecord> = {}): HelpCenterRevisionRecord => ({
  id, documentKind: 'help', lang: 'en', languageLabel: 'English', version: 1, title: id, summary: '',
  description: '', sections: [section('sample')], active: true,
  createdAtIso: created, updatedAtIso: created, createdByUserId: 'owner', updatedByUserId: 'owner', ...patch
});
const table = (...revisions: HelpCenterRevisionRecord[]): HelpCenterTable => ({
  seeded: true, activeRevisionId: revisions[0]?.id ?? null,
  revisionsById: Object.fromEntries(revisions.map(item => [item.id, item])), revisionIds: revisions.map(item => item.id),
  auditById: {}, auditIds: []
});

describe('Local document revisions and consent history', () => {
  let db: { helpCenter: HelpCenterTable };
  let service: LocalHelpCenterService;
  const flush = vi.fn(async () => {});
  const ensureLanguageLoaded = vi.fn(async () => {});
  const wait = vi.fn(async () => {});
  beforeEach(() => {
    db = { helpCenter: table() };
    flush.mockClear();
    ensureLanguageLoaded.mockClear();
    wait.mockClear();
    TestBed.configureTestingModule({ providers: [
      { provide: I18nService, useValue: { ensureLanguageLoaded, translateForLanguage: (key: string) => key } },
      { provide: LocalMemoryDb, useValue: {
        read: () => db, write: (update: (state: typeof db) => typeof db) => { db = update(db); },
        whenReady: async () => {}, flushToIndexedDb: flush
      } },
      { provide: RouteDelayService, useValue: { waitForRouteDelay: wait } }
    ] });
    service = TestBed.inject(LocalHelpCenterService);
  });
  afterEach(() => {
    vi.useRealTimers();
    TestBed.resetTestingModule();
  });

  it('shows editable tours across screens to administrators without exposing system revisions or their audit rows', async () => {
    // Consumers of HelpDocuments can offer an editor in addition to the public reader.
    class Editor extends LocalHelpCenterService {
      async loadEditor(context: string) {
        await this.helpCenterRepository.whenReady();
        const archive = this.table();
        this.assertBootstrappedState(archive, 'explanation', 'en', context);
        return this.stateFromTable(archive, 'explanation', 'en', context, true);
      }
    }
    const editor = TestBed.runInInjectionContext(() => new Editor());
    const guide = { documentKind: 'explanation', presentation: 'tour' };
    db.helpCenter = table(
      revision('system', { ...guide, contextKey: 'home', isSystem: true }),
      revision('draft', { ...guide, contextKey: 'home', active: false, version: 3 }),
      revision('published', { ...guide, contextKey: 'chat', version: 2 })
    );
    const entry = (id: string, revisionId: string | null): HelpCenterAuditRecord => ({
      id, revisionId, version: 1, action: 'update', lang: 'en', documentKind: 'explanation',
      createdAtIso: created, actorUserId: 'owner', message: id
    });
    db.helpCenter.auditById = { seed: entry('seed', 'system'), edit: entry('edit', 'draft'), old: entry('old', null) };
    db.helpCenter.auditIds = Object.keys(db.helpCenter.auditById);
    expect((await service.readState('explanation', 'en', 'home')).activeRevision?.id).toBe('system');
    const home = await editor.loadEditor('home');
    expect(home.activeRevision).toBeNull();
    expect(home.revisions.map(item => item.id)).toEqual(['draft', 'published']);
    expect(home.auditTrail.map(item => item.id)).toEqual(['edit', 'old']);
    expect((await editor.loadEditor('chat')).activeRevision?.id).toBe('published');
  });

  it('preserves the previous guide as inactive history and translates a new deployment revision only once', async () => {
    class LocalizedSeed extends SeedHelpCenterContentBuilder {
      static override defaultRevision(kind: HelpCenterDocumentKind, lang = 'en', context?: string | null,
        translate?: (key: string) => string) {
        const guide = super.defaultRevision(kind, lang, context);
        if (kind === 'explanation' && context === 'home' && translate) guide.title = translate('tour.home');
        return guide;
      }
    }
    class DeploymentSeed extends SeedHelpCenterRepository {
      protected override get seedBuilder() { return LocalizedSeed; }

      protected override legacyRevision(kind: HelpCenterDocumentKind, lang: string, context: string | null) {
        if (kind !== 'explanation' || context !== 'home') return null;
        return { ...this.seedBuilder.defaultRevision(kind, lang, context), id: 'legacy', version: 0, active: true };
      }
    }
    const seed = TestBed.runInInjectionContext(() => new DeploymentSeed());
    const translate = vi.spyOn(TestBed.inject(I18nService), 'translateForLanguage').mockReturnValue('Kezdőlap');
    try {
      expect(await seed.seedDefaults('hu')).toBe(true);
      const id = db.helpCenter.activeRevisionIdsByKind?.['explanation:hu:home'];
      expect(id).toBe(LocalizedSeed.defaultRevision('explanation', 'hu', 'home').id);
      expect(db.helpCenter.revisionsById[id!]).toMatchObject({ active: true, title: 'Kezdőlap' });
      expect(db.helpCenter.revisionsById['legacy']).toMatchObject({ active: false, version: 0 });
      expect(translate).toHaveBeenCalledExactlyOnceWith('tour.home', 'hu');
      expect(await seed.seedDefaults('hu')).toBe(false);
      expect(db.helpCenter.revisionIds.filter(item => item === 'legacy')).toHaveLength(1);
      expect(translate).toHaveBeenCalledOnce();
    } finally {
      translate.mockRestore();
    }
  });

  it('keeps an existing operator tour active when importing a new guide into a legacy table', async () => {
    class DeploymentSeed extends SeedHelpCenterRepository {
      seedHome() { return this.ensureSeeded('explanation', 'en', 'home'); }
    }
    const original = revision('operator-tour', {
      documentKind: 'explanation', contextKey: 'home', presentation: 'tour', version: 0
    });
    db.helpCenter = table(original);
    const seed = TestBed.runInInjectionContext(() => new DeploymentSeed());
    expect(await seed.seedHome()).toBe(true);
    expect(db.helpCenter.activeRevisionIdsByKind).toEqual({});
    expect(db.helpCenter.revisionIds).toHaveLength(2);
    const state = await service.readState('explanation', 'en', 'home');
    expect(state.activeRevision?.id).toBe(original.id);
    expect(await seed.seedHome()).toBe(true);
    expect(db.helpCenter.activeRevisionIdsByKind?.['explanation:en:home']).toBe(original.id);
    expect(db.helpCenter.revisionIds).toHaveLength(2);
  });

  it('prepares an incomplete imported guide without attributing it to a blank author or activating an empty archive', () => {
    class GuideImporter extends SeedHelpCenterRepository {
      preview(source: HelpCenterRevisionDto, author: string) {
        const draft = this.cloneRevision(source);
        const audit = this.auditEntry({ revision: draft, action: 'create', actorUserId: author, message: 'Import' });
        return { draft, audit };
      }
      restorePublication(lang: string) {
        const archive = this.memoryDb.read().helpCenter;
        return this.ensureActiveRevision(archive, 'help', lang, null, this.revisionsForKind(archive, 'help', lang, null));
      }
    }
    const seed = TestBed.runInInjectionContext(() => new GuideImporter());
    const source = LocalHelpCenterMapper.toDto(revision('imported'));
    Reflect.deleteProperty(source, 'sections');
    const { draft, audit } = seed.preview(source, ' ');
    expect(draft.sections).toEqual([]);
    expect(audit).toMatchObject({ actorUserId: 'system', action: 'create', revisionId: 'imported' });
    expect(seed.restorePublication('hu')).toBe(false);
    expect(db.helpCenter).toEqual(table());
  });

  it('previews unfinished editor imports with missing sections, images or markup', () => {
    class Editor extends LocalHelpCenterService {
      preview(draft: HelpCenterRevisionDto) {
        const first = draft.sections?.[0];
        return {
          document: this.cloneRevision(draft),
          cover: this.isSeededHelpImageRef(first?.imageUrls?.[0]),
          markup: this.normalizeSeededImageRefsInHtml(first?.contentHtml)
        };
      }
    }
    const editor = TestBed.runInInjectionContext(() => new Editor());
    const source = LocalHelpCenterMapper.toDto(revision('working'));
    Reflect.deleteProperty(source, 'sections');
    expect(editor.preview(source)).toMatchObject({ document: { sections: [] }, cover: false, markup: '' });
    source.sections = LocalHelpCenterMapper.toDto(revision('working', {
      sections: [section('about', { contentHtml: '', details: JSON.parse('[null,"About"]') })]
    })).sections;
    const preview = editor.preview(source);
    expect(preview.document.sections[0].contentHtml).toContain('<p>About</p>');
    expect(preview.document.sections[0].contentHtml).not.toContain('null');
  });

  it('derives stable section links from a missing identifier or title without overwriting an existing link', async () => {
    db.helpCenter = table(revision('legacy', { sections: [
      section('', { title: '  Getting Started  ' }),
      section('  Getting Started ', { title: 'More help' }),
      section('', { title: '  ' })
    ] }));
    const published = (await service.readState('help', 'en')).activeRevision!;
    expect(published.sections).toMatchObject([
      { id: 'getting-started', title: 'Getting Started' },
      { id: 'getting-started-2', title: 'More help' },
      { id: 'help-section-3', title: 'Help section 3' }
    ]);
  });

  it('hydrates legacy sections, disambiguates slugs, escapes literal text and drops empty content', async () => {
    db.helpCenter = table(revision('original', { headerColor: 'unknown', sections: [
      section('About Us', { contentHtml: '', blurb: 'A & B', details: ['<note>'], points: ['<one>', 'two'],
        panelSpan: 'span-2', imageUrls: ['photo', ' photo ', '', ...Array.from({ length: 10 }, (_, n) => 'image-' + n)] }),
      section('About-Us', { optional: true, guideStepId: 'hidden' }),
      section('!!!', { title: '', contentHtml: '<script>ignored</script><p>Visible</p>' }),
      section('empty', { contentHtml: '' })
    ] }));
    const result = await service.loadState('help', 'en');
    expect(wait).toHaveBeenCalledWith('/help/active');
    expect(result.activeRevision?.headerColor).toBe('amber');
    const sections = result.activeRevision!.sections;
    expect(sections.map(item => item.id)).toEqual(['about-us', 'about-us-2', 'section-3']);
    expect(sections[0]).toMatchObject({ panelSpan: 'span-2', optional: false });
    expect(sections[0].contentHtml).toContain('A &amp; B');
    expect(sections[0].contentHtml).toContain('&lt;note&gt;');
    expect(sections[0].contentHtml).toContain('<li>&lt;one&gt;</li>');
    expect(sections[0].imageUrls).toHaveLength(8);
    expect(sections[1]).toMatchObject({ optional: false, guideStepId: null });
    expect(sections[2].contentHtml).toBe('<p>Visible</p>');
    sections[0].title = 'changed';
    expect(result.revisions[0].sections[0].title).toBe('About Us');
    expect(db.helpCenter.revisionsById['original'].sections[0].title).toBe('About Us');
  });

  it('retains the lazy image reference across repeated loads and leaves ordinary and malformed sources alone', async () => {
    const image = 'help-seeded-image:en/home/intro';
    const encoded = encodeURIComponent(image);
    const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    const html = [
      '<img src="' + image + '">', '<img data-i18n-svg="old" data-lazy-src="' + image + '">',
      '<img src="' + pixel + '#lazy-src=' + encoded + '">', '<img src="/ordinary.webp">',
      '<img src="' + pixel + '#lazy-src=%ZZ">', '<img src="' + pixel + '">',
      '<img src="' + pixel + '#lazy-src=unrelated">'
    ].join('');
    db.helpCenter = table(revision('help', { sections: [section('media', { contentHtml: html })] }));
    const active = (await service.readState('help', 'en')).activeRevision!;
    const container = document.createElement('div');
    container.innerHTML = active.sections[0].contentHtml;
    const sources = [...container.querySelectorAll('img')].map(element => element.getAttribute('src'));
    expect(sources).toEqual([
      ...Array(3).fill(pixel + '#lazy-src=' + encoded), '/ordinary.webp', pixel + '#lazy-src=%ZZ', pixel, pixel + '#lazy-src=unrelated'
    ]);
    expect(container.querySelector('[data-lazy-src], [data-i18n-svg]')).toBeNull();
    db.helpCenter = table(LocalHelpCenterMapper.toRecord(active));
    expect((await service.readState('help', 'en')).activeRevision?.sections).toEqual(active.sections);
  });

  it('sorts the active language history separately from its audit trail and ignores unrelated documents', async () => {
    const older = revision('one', { active: false });
    const newer = revision('two', { version: 2 });
    const archive = table(newer, older, revision('terms', { documentKind: 'terms' }));
    archive.revisionIds.reverse();
    const audit = (id: string, patch: Partial<HelpCenterAuditRecord>): HelpCenterAuditRecord => ({
      id, documentKind: 'help', revisionId: 'two', action: 'activate', version: 2, lang: 'en',
      createdAtIso: created, actorUserId: 'owner', message: id, ...patch
    });
    archive.auditById = { old: audit('old', {}), latest: audit('latest', { createdAtIso: '2026-05-01T00:00:00Z' }),
      terms: audit('terms', { documentKind: 'terms' }), other: audit('other', { lang: 'hu' }) };
    archive.auditIds = ['missing', ...Object.keys(archive.auditById)];
    db.helpCenter = archive;
    const result = await service.readState('help', 'en');
    expect(result.revisions.map(item => item.id)).toEqual(['two', 'one']);
    expect(result.auditTrail.map(item => item.id)).toEqual(['latest', 'old']);
    expect(result.activeRevision?.id).toBe('two');
    expect((await service.readState('terms', 'en')).activeRevision?.id).toBe('terms');
    archive.activeRevisionIdsByKind = { 'terms:en': null };
    await expect(service.readState('terms', 'en')).rejects.toThrow('not bootstrapped');
  });

  it('restricts a tour and its guide fields to the requested screen and returns no active tour without a context', async () => {
    const context = 'profile.integrations';
    const tour = revision('tour', { documentKind: 'explanation', contextKey: context, presentation: 'tour',
      sections: [section('first', { guideStepId: ' button ' })] });
    db.helpCenter = {
      ...table(tour, { ...tour, id: 'hidden', active: false }),
      activeRevisionIdsByKind: { ['explanation:en:' + context]: tour.id },
      guideFieldIds: ['missing', 'button', 'other'], guideFieldsById: {
        button: { id: 'button', screenKey: context, group: 'first', order: 0, i18nKey: 'key' },
        other: { id: 'other', screenKey: 'home', group: 'first', order: 1, i18nKey: 'other' }
      }
    };
    expect(await service.readState('explanation', 'en', context)).toMatchObject({
      activeRevision: { id: 'tour', presentation: 'tour', sections: [{ guideStepId: 'button' }] },
      revisions: [{ id: 'tour' }], guideFields: [{ id: 'button' }]
    });
    expect(await service.readState('explanation', 'en')).toMatchObject({ activeRevision: null, revisions: [], guideFields: [] });
  });

  it('separates group content from shared privacy and refuses missing group revisions', async () => {
    const group = table(revision('group-help'));
    db.helpCenter = { ...table(revision('policy', { documentKind: 'privacy' })),
      activeRevisionIdsByKind: { privacy: 'policy' }, baseGroups: { group } };
    expect((await service.readState('help', 'en', null, 'group')).activeRevision?.id).toBe('group-help');
    expect((await service.readState('privacy', 'en', null, 'group')).activeRevision?.id).toBe('policy');
    const repository = TestBed.inject(LocalHelpCenterRepository);
    repository.updateTable(previous => ({ ...previous, activeRevisionId: 'unknown' }), 'group');
    await expect(service.readState('help', 'en', null, 'group')).rejects.toThrow('not bootstrapped');
    await expect(service.readState('help', 'en', null, 'missing')).rejects.toThrow('group content');
    expect((await service.readState('privacy', 'en')).activeRevision?.id).toBe('policy');
  });

  it('uses the request version or first policy version when migrating an unversioned policy', async () => {
    db.helpCenter = table(revision('policy', { documentKind: 'privacy', version: 0,
      sections: [section('', { title: 'Email offers', optional: true })] }));
    const request = { userId: 'alice', revisionId: 'policy', revisionVersion: 0, approvedOptionalSectionIds: ['email-offers'] };
    expect(await service.savePrivacyConsent(request)).toMatchObject({
      revisionVersion: 1, approvedOptionalSectionIds: ['email-offers']
    });
    expect(await service.savePrivacyConsent({ ...request, revisionVersion: 5 })).toMatchObject({ revisionVersion: 5 });
  });

  it('refuses to infer publication when a legacy policy has neither an active pointer nor an active version', async () => {
    db.helpCenter = table(revision('draft', { documentKind: 'privacy', active: false }));
    await expect(service.readState('privacy', 'en')).rejects.toThrow('not bootstrapped');
  });

  it('rejects incomplete consent identities and treats omitted or empty legacy choices as unapproved', async () => {
    db.helpCenter = table(revision('privacy', { documentKind: 'privacy', sections: [
      section('analytics', { optional: true })
    ] }));
    await expect(service.savePrivacyConsent(JSON.parse('{}'))).rejects.toThrow('A user and privacy revision are required');
    expect(db.helpCenter.privacyConsentsById).toBeUndefined();
    const identity = { userId: 'alice', revisionId: 'privacy', revisionVersion: 1 };
    const accepted = await service.savePrivacyConsent({ ...identity, approvedOptionalSectionIds: JSON.parse('[null,"analytics"]') });
    expect(accepted.approvedOptionalSectionIds).toEqual(['analytics']);
    const cleared = await service.savePrivacyConsent(JSON.parse(JSON.stringify(identity)));
    expect(cleared.approvedOptionalSectionIds).toEqual([]);
    expect(cleared.acceptedAtIso).toBe(accepted.acceptedAtIso);
  });

  it('stores only recognized optional choices and keeps the original acceptance timestamp until a newer policy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(created));
    const policy = revision('privacy', { documentKind: 'privacy', version: 4, sections: [
      section('required'), section('analytics', { optional: true }), section('ads', { optional: true })
    ] });
    db.helpCenter = table(policy);
    const request = { userId: ' alice ', revisionId: ' privacy ', revisionVersion: 1,
      approvedOptionalSectionIds: ['analytics', 'required', ' ads ', 'analytics', 'unknown'] };
    const accepted = await service.savePrivacyConsent({ ...request, source: 'entry' });
    expect(accepted).toMatchObject({ id: 'alice::privacy', source: 'entry', revisionVersion: 4,
      approvedOptionalSectionIds: ['ads', 'analytics'], acceptedAtIso: new Date(created).toISOString() });
    vi.setSystemTime(new Date('2026-04-01T00:00:00Z'));
    const updated = await service.savePrivacyConsent({ ...request, approvedOptionalSectionIds: [] });
    expect(updated).toMatchObject({ source: 'settings', acceptedAtIso: accepted.acceptedAtIso, approvedOptionalSectionIds: [] });
    expect(updated.updatedAtIso).not.toBe(updated.acceptedAtIso);
    policy.version++;
    const renewed = await service.savePrivacyConsent(request);
    expect(renewed.acceptedAtIso).toBe(updated.updatedAtIso);
    expect(await service.loadPrivacyConsent('alice', 'privacy')).toEqual(renewed);
    expect(await service.loadPrivacyConsent('bob', 'privacy')).toBeNull();
    expect(db.helpCenter.privacyConsentIds).toEqual(['alice::privacy']);
    expect(wait).toHaveBeenLastCalledWith('/privacy/consents');
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it('restores the latest account consent by timestamp with a revision fallback for invalid legacy dates', async () => {
    const saved = (revisionVersion: number, updatedAtIso: string, userId = 'alice') => ({
      id: userId + '::v' + revisionVersion, userId, revisionId: 'v' + revisionVersion, revisionVersion, updatedAtIso,
      acceptedAtIso: '', source: 'entry', approvedOptionalSectionIds: ['analytics']
    });
    const rows = [saved(1, ''), saved(3, 'unknown'), saved(9, created, 'bob'), saved(0, '')];
    db.helpCenter.privacyConsentsById = Object.fromEntries(rows.map(row => [row.id, row]));
    expect(await service.loadPrivacyConsent('alice', 'missing')).toMatchObject({ revisionVersion: 3 });
    rows[0].acceptedAtIso = created;
    expect(await service.loadPrivacyConsent('alice', 'missing')).toMatchObject({ revisionVersion: 1 });
    expect(await service.loadPrivacyConsent('alice', 'v3')).toMatchObject({ revisionVersion: 3 });
  });

  it('rejects empty identities, missing policies and non-privacy revisions without a persistence attempt', async () => {
    db.helpCenter = table(revision('help'));
    const request = { userId: 'alice', revisionId: 'missing', revisionVersion: 1, approvedOptionalSectionIds: [] };
    expect(await service.loadPrivacyConsent(' ', 'policy')).toBeNull();
    expect(await service.loadPrivacyConsent('alice', '')).toBeNull();
    await expect(service.savePrivacyConsent({ ...request, userId: '' })).rejects.toThrow('required');
    await expect(service.savePrivacyConsent({ ...request, revisionId: ' ' })).rejects.toThrow('required');
    await expect(service.savePrivacyConsent(request)).rejects.toThrow('not found');
    await expect(service.savePrivacyConsent({ ...request, revisionId: 'help' })).rejects.toThrow('not found');
    expect(flush).not.toHaveBeenCalled();
  });

  it('initializes one language, persists its guide fields once and repairs missing active pointers without duplicating history', async () => {
    const seed = TestBed.inject(SeedHelpCenterRepository);
    expect(await seed.seedDefaults('en')).toBe(true);
    const archive = db.helpCenter;
    const guide = SeedHelpCenterContentBuilder.defaultRevision('explanation', 'en', 'home');
    const policy = SeedHelpCenterContentBuilder.defaultRevision('privacy', 'en');
    expect(archive.activeRevisionIdsByKind?.['privacy:en']).toBe(policy.id);
    expect(archive.activeRevisionIdsByKind?.['explanation:en:home']).toBe(guide.id);
    expect(archive.guideFieldIds?.some(id => id.startsWith('home:'))).toBe(true);
    expect(Object.values(archive.revisionsById).every(value => value.lang === 'en')).toBe(true);
    expect(archive.auditIds).toHaveLength(archive.revisionIds.length);
    ensureLanguageLoaded.mockClear();
    expect(await seed.seedDefaults('en')).toBe(false);
    expect(flush).toHaveBeenCalledOnce();
    db.helpCenter = { ...archive, activeRevisionIdsByKind: {} };
    expect(await seed.seedDefaults('en')).toBe(true);
    expect(db.helpCenter.activeRevisionIdsByKind).toEqual(archive.activeRevisionIdsByKind);
    expect(db.helpCenter.auditIds).toEqual(archive.auditIds);
    expect(ensureLanguageLoaded).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('rebuilds missing field records even if a legacy field index already contains every key', async () => {
    const seed = TestBed.inject(SeedHelpCenterRepository);
    await seed.seedDefaults('en');
    const archive = db.helpCenter;
    db.helpCenter = { ...archive, guideFieldsById: undefined };
    expect(await seed.seedDefaults('en')).toBe(true);
    expect(db.helpCenter.guideFieldsById).toEqual(archive.guideFieldsById);
    expect(db.helpCenter.auditIds).toEqual(archive.auditIds);
    expect(await seed.seedDefaults('en')).toBe(false);
  });

  it('upgrades old system-owned help and tours but retains the active operator-authored guide', async () => {
    const system = { createdByUserId: 'system', updatedByUserId: 'system', version: 0 };
    const tour = { documentKind: 'explanation', presentation: 'tour', version: 0 };
    db.helpCenter = table(
      revision('old-help', system),
      revision('old-system', { ...tour, ...system, contextKey: 'home' }),
      revision('custom', { ...tour, contextKey: 'chat' })
    );
    db.helpCenter.activeRevisionIdsByKind = { 'explanation:en:chat': 'custom' };
    const seed = TestBed.inject(SeedHelpCenterRepository);
    await seed.seedDefaults('en');
    const archive = db.helpCenter;
    expect(archive.revisionsById['old-help'].active).toBe(false);
    expect(archive.revisionsById['old-system'].active).toBe(false);
    expect(archive.activeRevisionId).toBe(SeedHelpCenterContentBuilder.defaultRevision('help', 'en').id);
    expect(archive.revisionsById['custom'].active).toBe(true);
    expect(archive.activeRevisionIdsByKind?.['explanation:en:chat']).toBe('custom');
    const bundled = SeedHelpCenterContentBuilder.defaultRevision('explanation', 'en', 'chat');
    expect(archive.revisionsById[bundled.id].active).toBe(false);
    expect(await seed.seedDefaults('en')).toBe(false);
  });

  it('keeps audit actions, section arrays and optional privacy selections isolated across storage conversions', () => {
    const record = revision('guide', { presentation: 'tour', sections: [
      section('a', { imageUrls: ['photo'], points: ['tip'], details: ['detail'], panelSpan: 'span-1' }),
      section('b', { panelSpan: 'span-3' })
    ] });
    const dto = LocalHelpCenterMapper.toDto(record);
    const copy = LocalHelpCenterMapper.toRecord(dto);
    dto.sections[0].imageUrls?.push('new');
    dto.sections[0].points?.push('new');
    dto.sections[0].details?.push('new');
    expect(copy.sections).toEqual(record.sections);
    expect(copy.presentation).toBe('tour');
    const audit: HelpCenterAuditRecord = {
      id: 'notice', documentKind: 'unknown', action: 'obsolete', revisionId: null, version: null,
      message: '', actorUserId: 'alice', createdAtIso: created
    };
    expect(LocalHelpCenterMapper.toDto(audit)).toMatchObject({ action: 'update', documentKind: undefined });
    expect(LocalHelpCenterMapper.toDto({ ...audit, action: JSON.parse('null') }).action).toBe('update');
    for (const action of ['seed', 'activate', 'create', 'update', 'delete']) {
      const current = LocalHelpCenterMapper.toDto({ ...audit, action, documentKind: 'terms' });
      expect(LocalHelpCenterMapper.toRecord(current)).toMatchObject({ action, documentKind: 'terms' });
    }
    const accepted = {
      id: 'privacy', userId: 'alice', revisionId: 'policy', revisionVersion: 1,
      approvedOptionalSectionIds: ['analytics'], acceptedAtIso: created, updatedAtIso: created, source: 'settings'
    };
    const consent = LocalHelpCenterMapper.toDto(accepted);
    const stored = LocalHelpCenterMapper.toRecord(consent);
    consent.approvedOptionalSectionIds.push('ads');
    expect(stored).toEqual(accepted);
    expect(LocalHelpCenterMapper.toDto({ ...accepted, source: 'legacy' }).source).toBe('entry');
    Reflect.deleteProperty(accepted, 'source');
    expect(LocalHelpCenterMapper.toDto(accepted).source).toBe('entry');
  });

  it('prefers a supported browser locale for unknown requests and falls back to English for unknown browsers', async () => {
    db.helpCenter = table(revision('english'), revision('magyar', { lang: 'hu', languageLabel: 'Magyar' }));
    try {
      vi.stubGlobal('navigator', { languages: ['en-US', 'hu-HU'] });
      expect((await service.readState('help', 'fr')).activeRevision?.id).toBe('magyar');
      expect((await service.readState('help', 'en')).activeRevision?.id).toBe('english');
      vi.stubGlobal('navigator', { language: 'de-AT' });
      expect((await service.readState()).activeRevision?.id).toBe('english');
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps old screen tours readable without a field index and disambiguates non-Latin section labels', async () => {
    db.helpCenter = table(revision('intro', {
      documentKind: 'explanation', contextKey: 'chat', presentation: 'tour',
      sections: [section('開始'), section('続き', { guideStepId: '  ' })]
    }));
    const result = await service.readState('explanation', 'en', 'chat');
    expect(result.guideFields).toEqual([]);
    expect(result.activeRevision?.sections).toMatchObject([
      { id: 'section-1', title: '開始', guideStepId: null },
      { id: 'section-2', title: '続き', guideStepId: null }
    ]);
  });

  it('requires an active pointer when the legacy help document or policy is explicitly unpublished', async () => {
    db.helpCenter = table(revision('help'), revision('policy', { documentKind: 'privacy' }));
    db.helpCenter.activeRevisionId = null;
    db.helpCenter.activeRevisionIdsByKind = { privacy: null };
    await expect(service.readState('help', 'en')).rejects.toThrow('not bootstrapped');
    await expect(service.readState('privacy', 'en')).rejects.toThrow('not bootstrapped');
    await expect(service.loadPrivacyConsent('alice', 'policy')).resolves.toBeNull();
    db.helpCenter.activeRevisionIdsByKind = { privacy: 'policy' };
    expect((await service.readState('privacy', 'en')).activeRevision?.id).toBe('policy');
  });

  it('restores a missing active index from the only custom help revision without reseeding it', async () => {
    db.helpCenter = { ...table(revision('custom', { active: false })), seeded: false, activeRevisionId: null };
    const seed = TestBed.inject(SeedHelpCenterRepository);
    expect(await seed.seedDefaults('en')).toBe(true);
    expect(db.helpCenter.activeRevisionIdsByKind?.['help:en']).toBe('custom');
    expect(db.helpCenter.activeRevisionId).toBe('custom');
    expect(db.helpCenter.seeded).toBe(true);
    expect((await service.readState('help', 'en')).activeRevision?.id).toBe('custom');
    expect(await seed.seedDefaults('en')).toBe(false);
  });

  it('reports the exact missing seed instead of silently substituting an unrelated guide or language', () => {
    expect(() => SeedHelpCenterContentBuilder.defaultRevision('explanation', 'en', 'unknown-screen'))
      .toThrow('Missing template content seed: explanation:en:unknown-screen');
    expect(() => SeedHelpCenterContentBuilder.defaultRevision('help', 'de'))
      .toThrow('Missing template content seed: help:de:');
  });
});
