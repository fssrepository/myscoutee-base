import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';
import { HelpCenterContentBuilder } from '../../../base/builders/help/help-center-content.builder';
import { HttpHelpCenterService } from './help-center.service';

const createdAtIso = '2026-03-01T10:00:00Z';
const section = {
  id: ' messages ', title: ' Messages ', icon: ' ', blurb: ' Start a chat ', guideStepId: ' compose ',
  contentHtml: ' <p>Send a message.</p> ', imageUrls: [' /one.jpg ', '/one.jpg', '', '/two.jpg'], panelSpan: 'wide'
};
const revision = {
  id: ' guide ', version: 3.8, lang: 'hu-HU', contextKey: ' chat ', headerColor: 'blue',
  isSystem: true, active: true, createdAtIso, createdByUserId: ' editor ', presentation: 'tour', sections: [section]
};
const consentRequest = {
  userId: 'alex', revisionId: 'privacy', revisionVersion: 4, approvedOptionalSectionIds: ['analytics', 'updates'], source: 'entry' as const
};

function setup() {
  const get = vi.fn(), post = vi.fn();
  const withRequestTimeout = vi.fn((_path: string, operation: Promise<unknown>) => operation);
  TestBed.configureTestingModule({ providers: [
    { provide: HttpClient, useValue: { get, post } },
    { provide: RouteDelayService, useValue: { withRequestTimeout } }
  ] });
  return { service: TestBed.inject(HttpHelpCenterService), get, post, withRequestTimeout };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
});

describe('Help center HTTP documents', () => {
  it('requests the selected group and guide language, then retains only complete tour sections and fields', async () => {
    const { get, service, withRequestTimeout } = setup();
    const field = { id: ' compose ', screenKey: ' chat ', group: ' composer ', i18nKey: ' guide.compose ', order: 2.4 };
    get.mockReturnValue(of({
      activeRevision: { ...revision, sections: [section, null, { ...section, id: '' }, { ...section, title: ' ' },
        { ...section, contentHtml: '' }] },
      guideFields: [field, { ...field, screenKey: ' ' }, { ...field, id: '' }, { ...field, group: '' },
        { ...field, i18nKey: '' }]
    }));
    const result = await service.loadState('explanation', ' HU-HU ', ' chat ', 'team');
    expect(get).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/explanation\/active$/),
      { params: { lang: 'hu', contextKey: 'chat', baseGroupId: 'team' } });
    expect(withRequestTimeout).toHaveBeenCalledWith('/explanation/active', expect.anything(), 'Help center request timed out.');
    expect(result.guideFields).toEqual([{ id: 'compose', screenKey: 'chat', group: 'composer', i18nKey: 'guide.compose', order: 2 }]);
    expect(result.activeRevision).toMatchObject({
      id: 'guide', documentKind: 'explanation', contextKey: 'chat', version: 3, lang: 'hu', languageLabel: 'Magyar',
      headerColor: 'blue', active: true, isSystem: true, presentation: 'tour', updatedAtIso: createdAtIso, updatedByUserId: 'editor',
      sections: [{ id: 'messages', title: 'Messages', icon: 'help_outline', blurb: 'Start a chat', guideStepId: 'compose',
        contentHtml: '<p>Send a message.</p>', imageUrls: ['/one.jpg', '/two.jpg'], panelSpan: 'span-2' }]
    });
  });

  it('restores a legacy guide without a screen key and skips incomplete guide and audit rows', async () => {
    const { get, service } = setup();
    const field = { id: 'welcome', screenKey: 'home', group: 'entry', i18nKey: 'intro.welcome' };
    get.mockReturnValue(of({
      activeRevision: { id: 'v1', version: 1, sections: [
        { id: 'intro', title: 'Welcome', contentHtml: '<p>Start here</p>' }
      ] },
      guideFields: [null, field],
      auditTrail: [{ action: 'create' }, { id: 'one', action: 'activate', revisionId: 'v1' }]
    }));
    const result = await service.loadState('explanation', 'en');
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/explanation\/active$/), { params: { lang: 'en' } });
    expect(result.activeRevision).toMatchObject({
      contextKey: null, presentation: 'document',
      sections: [{ id: 'intro', icon: 'help_outline', blurb: '', guideStepId: undefined }]
    });
    expect(result.guideFields).toEqual([{ ...field, order: 0 }]);
    expect(result.auditTrail).toMatchObject([{ id: 'one', revisionId: 'v1', createdAtIso: '' }]);
  });

  it('sorts revision history and audit entries newest first while excluding invalid versions, actions and duplicate locales', async () => {
    const { get, service } = setup();
    const audit = { id: 'create', action: 'create', revisionId: ' old ', version: 1.7, actorUserId: ' author ', createdAtIso };
    get.mockReturnValue(of({
      activeRevision: { id: 'invalid', version: -1 },
      revisions: [{ id: 'old', version: 1 }, { id: 'bad', version: 0 }, { version: 5 }, {
        ...revision, title: ' Guide ', description: ' Details ', languageLabel: ' Hungarian ', headerColor: 'unknown',
        sections: [{ ...section, optional: true, icon: 'info', imageUrls: Array.from({ length: 10 }, (_, i) => String(i)) }]
      }],
      auditTrail: [audit, { ...audit, action: 'unknown' }, { ...audit, id: '' },
        { id: 'active', action: 'activate', createdAtIso: '2026-04-01T12:00:00Z', message: ' Published ' }],
      availableLanguages: [{ lang: 'hu-HU', label: ' Hungarian ' }, { lang: 'hu' }, { lang: 'en-US' }, { lang: 'xx' }]
    }));
    const result = await service.loadState('terms', 'en', 'chat', 'team');
    expect(get.mock.calls[0][1].params).toEqual({ lang: 'en', baseGroupId: 'team' });
    expect(result.activeRevision).toBeNull();
    expect(result.revisions.map(item => item.id)).toEqual(['guide', 'old']);
    expect(result.revisions[0]).toMatchObject({ title: 'Guide', description: 'Details', headerColor: 'amber', contextKey: null,
      presentation: 'document', languageLabel: 'Hungarian', sections: [{ icon: 'info', optional: true }] });
    expect(result.revisions[0].sections[0].imageUrls).toHaveLength(8);
    expect(result.revisions[1]).toMatchObject({ title: 'Terms revision v1', lang: 'en', sections: [] });
    expect(result.auditTrail).toMatchObject([
      { id: 'active', message: 'Published', documentKind: 'terms', revisionId: null, version: null },
      { id: 'create', revisionId: 'old', version: 1, actorUserId: 'author' }
    ]);
    expect(result.availableLanguages).toEqual([{ lang: 'hu', label: 'Hungarian' }, { lang: 'en', label: 'English' }]);
  });

  it('keeps privacy website-wide and prefers a non-English browser language when none is specified', async () => {
    const { service, get } = setup();
    vi.stubGlobal('navigator', { languages: ['en-GB', 'hu-HU'] });
    get.mockReturnValueOnce(of({ activeRevision: revision })).mockReturnValueOnce(of(null));
    const privacy = await service.loadState('privacy', null, 'chat', 'group');
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/privacy\/active$/), { params: { lang: 'hu' } });
    expect(privacy.activeRevision).toMatchObject({ documentKind: 'privacy', presentation: 'document', contextKey: null });
    vi.stubGlobal('navigator', { language: 'en-US' });
    const empty = await service.loadState('explanation', null, 'unknown-screen');
    expect(get.mock.calls[1][1].params).toEqual({ lang: 'en' });
    expect(empty).toEqual({ activeRevision: null, revisions: [], auditTrail: [], guideFields: [],
      availableLanguages: [{ lang: 'en', label: 'English' }, { lang: 'hu', label: 'Magyar' }] });
  });

  it('normalizes externally supplied document state independently of the HTTP transport and propagates network errors', async () => {
    const { service, get } = setup();
    const input = { ...service.normalizeExternalState(null), availableLanguages: [{ lang: 'hu-HU', label: 'Magyar' }] };
    const external = service.normalizeExternalState(input);
    expect(external.availableLanguages).toEqual([{ lang: 'hu', label: 'Magyar' }]);
    expect(input.availableLanguages[0].lang).toBe('hu-HU');
    expect(get).not.toHaveBeenCalled();
    get.mockReturnValue(throwError(() => new Error('offline')));
    await expect(service.loadState()).rejects.toThrow('offline');
    expect(get.mock.calls[0][0]).toMatch(/\/help\/active$/);
  });
});

describe('Privacy consent HTTP records', () => {
  it('does not fabricate timestamps for a legacy consent returned without audit metadata', async () => {
    const { get, service } = setup();
    get.mockReturnValue(of({ userId: 'alex', revisionId: 'privacy' }));
    await expect(service.loadPrivacyConsent('alex', 'privacy')).resolves.toMatchObject({
      id: 'alex::privacy', acceptedAtIso: '', updatedAtIso: '', approvedOptionalSectionIds: []
    });
  });

  it('requires both identifiers and only requests a minimum version when it is positive', async () => {
    const { get, service } = setup();
    expect(await service.loadPrivacyConsent('', 'privacy')).toBeNull();
    expect(await service.loadPrivacyConsent('alex', ' ')).toBeNull();
    expect(get).not.toHaveBeenCalled();
    get.mockReturnValueOnce(of(null)).mockReturnValueOnce(of({ ...consentRequest, acceptedAtIso: createdAtIso,
      approvedOptionalSectionIds: [' updates ', '', 'analytics', 'updates', null] }));
    expect(await service.loadPrivacyConsent(' alex ', ' privacy ', 0)).toBeNull();
    expect(get.mock.calls[0][1].params).toEqual({ userId: 'alex', revisionId: 'privacy' });
    const result = await service.loadPrivacyConsent('alex', 'privacy', 4.9);
    expect(get).toHaveBeenLastCalledWith(expect.stringMatching(/\/privacy\/consents$/),
      { params: { userId: 'alex', revisionId: 'privacy', revisionVersion: '4' } });
    expect(result).toEqual({ ...consentRequest, id: 'alex::privacy', acceptedAtIso: createdAtIso, updatedAtIso: createdAtIso });
  });

  it('rejects a missing saved revision and returns the approved choices from the server', async () => {
    const { service, post } = setup();
    post.mockReturnValueOnce(of({ userId: 'alex' })).mockReturnValueOnce(of({
      id: ' consent ', userId: ' alex ', revisionId: ' privacy ', revisionVersion: 0, acceptedAtIso: createdAtIso,
      updatedAtIso: '2026-04-02T00:00:00Z'
    }));
    await expect(service.savePrivacyConsent(consentRequest)).rejects.toThrow('Privacy consent could not be saved.');
    const saved = await service.savePrivacyConsent(consentRequest);
    expect(post).toHaveBeenLastCalledWith(expect.stringMatching(/\/privacy\/consents$/), consentRequest);
    expect(saved).toMatchObject({ id: 'consent', userId: 'alex', revisionId: 'privacy', revisionVersion: 1,
      source: 'settings', approvedOptionalSectionIds: [], updatedAtIso: '2026-04-02T00:00:00Z' });
  });
});

describe('Rendering published help sections', () => {
  it('adds the first illustration as a deferred image and escapes its title without duplicating existing images', () => {
    const original = { id: 'guide', title: 'A & "B" <C>', blurb: 'Start', icon: '', contentHtml: '<p>About</p>',
      imageUrls: ['/guide.jpg?x=3&y=4'] };
    const rendered = HelpCenterContentBuilder.dialogSection(original);
    expect(rendered.html).toContain('#lazy-src=' + encodeURIComponent(original.imageUrls[0]));
    expect(rendered.html).toContain('alt="A &amp; &quot;B&quot; &lt;C&gt;"');
    expect(rendered.showIcon).toBe(false);
    const existing = '<p>Intro</p><img src="/embedded.jpg">';
    expect(HelpCenterContentBuilder.dialogSection({ ...original, contentHtml: existing }).html).toBe(existing);
  });

  it.each([
    ['<!-- panel: compact -->', 'span-1'], ['<section data-width="double">More</section>', 'span-2'],
    ['<div class="help-panel--full">Text</div>', 'span-3'], ['<p>Text</p>', null]
  ])('accepts stored layout markers and gives explicit section width priority for %s', (contentHtml, layout) => {
    const source = { id: 'guide', title: 'Guide', icon: '', blurb: '', contentHtml: contentHtml! };
    expect(HelpCenterContentBuilder.dialogSection(source)).toMatchObject({ layout, showIcon: true, icon: 'tips_and_updates' });
    expect(HelpCenterContentBuilder.dialogSection({ ...source, panelSpan: 'span-1' }).layout).toBe('span-1');
  });
});
