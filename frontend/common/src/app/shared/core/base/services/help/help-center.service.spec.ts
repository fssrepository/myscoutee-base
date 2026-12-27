import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HelpCenterDocumentKind, HelpCenterStateDto } from '../../../contracts/content/content.interface';
import { HelpCenterStore } from '../../../../ui/context/stores/app/help-center.store';
import { ROUTE_ADAPTERS } from '../../application-services';
import { SessionService } from '../accounts/session.service';
import { I18nService } from '../localization/i18n.service';
import { HelpCenterService } from './help-center.service';

function documentState(id: string, version: number): HelpCenterStateDto {
  const revision = {
    id, version, lang: 'hu', languageLabel: 'Magyar', title: id, summary: '', description: '', active: true,
    createdAtIso: '', createdByUserId: 'editor', updatedAtIso: '', updatedByUserId: 'editor',
    sections: [{ id: 'intro', icon: 'info', title: 'Intro', blurb: '', contentHtml: '<p>Intro</p>', imageUrls: ['/saved.jpg'] }]
  };
  return {
    activeRevision: revision, revisions: [revision], availableLanguages: [{ lang: 'hu', label: 'Magyar' }],
    auditTrail: [{ id: 'publish', revisionId: id, version, action: 'activate', actorUserId: 'editor', createdAtIso: '', message: 'Published' }],
    guideFields: [{ id: 'send', screenKey: 'chat', group: 'compose', i18nKey: 'chat.send', order: 0 }]
  };
}

// A host can scope its help, terms and explanations to the currently selected group.
class GroupDocuments extends HelpCenterService {
  readonly group = signal<string | null>('first');
  protected override readonly contentGroupId = this.group;
  constructor() {
    super();
    this.watchContentGroup();
  }
}

function setup() {
  const currentLanguage = signal('hu');
  const loadState = vi.fn().mockImplementation(async (kind: HelpCenterDocumentKind) => documentState(kind, 3));
  const loadPrivacyConsent = vi.fn(), savePrivacyConsent = vi.fn();
  const adapter = { loadState, loadPrivacyConsent, savePrivacyConsent };
  TestBed.configureTestingModule({ providers: [
    { provide: SessionService, useValue: {} },
    { provide: I18nService, useValue: { currentLanguage } },
    { provide: ROUTE_ADAPTERS, useValue: { reference: () => adapter } }
  ] });
  return { ...adapter, currentLanguage, service: TestBed.inject(HelpCenterService), store: TestBed.inject(HelpCenterStore) };
}

afterEach(() => TestBed.resetTestingModule());

describe('Shared help documents', () => {
  it('removes active labels on withdrawal while retaining text-only revision history', async () => {
    const {service, loadState, store} = setup();
    expect(service.activeTermsRevision()).toBeNull();
    expect(store.activePrivacyRevision()).toBeNull();
    const saved = documentState('no-media', 4);
    delete saved.activeRevision!.sections[0].imageUrls;
    loadState.mockResolvedValueOnce(saved);
    await service.preload('privacy');
    expect(service.activePrivacyRevision()?.sections[0].imageUrls).toEqual([]);
    expect(service.privacyState()?.revisions[0].sections[0].imageUrls).toEqual([]);
    expect(store.activePrivacyRevision()?.title).toBe('no-media');
    service.applyState('privacy', {...saved, activeRevision: null});
    expect(service.activePrivacyVersionLabel()).toBe('');
    expect(store.activePrivacyRevision()).toBeNull();
    expect(store.privacyState()?.revisions[0].version).toBe(4);
    store.setPrivacyState(null);
    expect(store.privacyState()).toBeNull();
    expect(store.activePrivacyRevision()).toBeNull();
  });

  it('retains incoming documents published before the group change effect is delivered', () => {
    setup();
    const service = TestBed.runInInjectionContext(() => new GroupDocuments());
    TestBed.tick();
    service.group.set('second');
    for (const kind of ['help', 'terms', 'explanation'] as const) {
      service.applyState(kind, documentState('second-' + kind, 6));
    }
    TestBed.tick();
    expect(service.activeRevision()?.id).toBe('second-help');
    expect(service.activeTermsRevision()?.id).toBe('second-terms');
    expect(service.activeExplanationRevision()?.id).toBe('second-explanation');
  });

  it('keeps the active privacy section independent from later edits to the policy source and detail arrays', () => {
    const {store} = setup();
    const saved = documentState('privacy', 5);
    const section = saved.activeRevision!.sections[0];
    section.details = ['Retention'];
    section.points = ['Consent'];
    delete section.imageUrls;
    store.setPrivacyState(saved);
    section.details.push('Later');
    section.points.length = 0;
    expect(store.activePrivacyRevision()?.sections[0]).toMatchObject({
      details: ['Retention'], points: ['Consent'], imageUrls: []
    });
    store.activePrivacyRevision()!.sections[0].details!.push('Draft');
    expect(store.privacyState()?.activeRevision?.sections[0].details).toEqual(['Retention']);
  });

  it('coalesces overlapping startup loads by document and publishes privacy to the policy store', async () => {
    const { service, loadState, store } = setup();
    expect(service.activeVersionLabel()).toBe('');
    expect(service.hasActivePrivacyRevision()).toBe(false);
    expect(service.hasActiveExplanationRevision()).toBe(false);
    await Promise.all([service.preloadAll(), service.preload(), service.preload('terms'), service.preload('privacy')]);
    expect(loadState.mock.calls).toEqual([
      ['help', 'hu', undefined, null], ['privacy', 'hu', undefined, null], ['terms', 'hu', undefined, null]
    ]);
    expect(service.hasActiveRevision()).toBe(true);
    expect(service.hasActiveTermsRevision()).toBe(true);
    expect(service.hasActivePrivacyRevision()).toBe(true);
    expect(service.activeVersionLabel()).toBe('v3');
    expect(service.activeTermsVersionLabel()).toBe('v3');
    expect(service.activePrivacyVersionLabel()).toBe('v3');
    expect(service.activeTermsRevision()?.id).toBe('terms');
    expect(service.activePrivacyRevision()?.id).toBe('privacy');
    expect(store.activePrivacyRevision()?.id).toBe('privacy');
    expect(service.explanationState()).toBeNull();
    expect(service.activeExplanationVersionLabel()).toBe('');
  });

  it('releases failed preload requests for retry and keeps the last published revision on refresh failure', async () => {
    const { service, loadState } = setup();
    loadState.mockRejectedValueOnce(new Error('offline'));
    const first = await Promise.allSettled([service.preload(), service.preload()]);
    expect(first.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(loadState).toHaveBeenCalledOnce();
    expect(service.hasActiveRevision()).toBe(false);
    await service.preload();
    expect(service.activeRevision()?.id).toBe('help');
    loadState.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.refresh()).rejects.toThrow('timeout');
    expect(service.activeVersionLabel()).toBe('v3');
    loadState.mockResolvedValueOnce(documentState('updated', 4));
    await service.preload();
    expect(service.activeVersionLabel()).toBe('v4');
    expect(service.activeRevision()?.id).toBe('updated');
  });

  it('selects the requested explanation language and falls back to the current UI language on the next refresh', async () => {
    const { service, currentLanguage, loadState } = setup();
    await service.loadExplanationState('chat', 'en');
    expect(loadState).toHaveBeenLastCalledWith('explanation', 'en', 'chat', null);
    expect(service.hasActiveExplanationRevision()).toBe(true);
    expect(service.activeExplanationVersionLabel()).toBe('v3');
    await service.loadExplanationState('profile');
    expect(loadState).toHaveBeenLastCalledWith('explanation', 'hu', 'profile', null);
    currentLanguage.set('en');
    await service.refresh('explanation', 'notifications');
    expect(loadState).toHaveBeenLastCalledWith('explanation', 'en', 'notifications', null);
    expect(service.state()).toBeNull();
    expect(service.termsState()).toBeNull();
    expect(service.privacyState()).toBeNull();
  });

  it('isolates published documents from adapter and caller edits to sections, history and guide fields', async () => {
    const { service, loadState } = setup();
    const response = documentState('initial', 5);
    loadState.mockResolvedValueOnce(response);
    const editable = await service.refresh();
    response.activeRevision!.sections[0].imageUrls!.push('/adapter.jpg');
    response.revisions[0].sections[0].title = 'Changed at source';
    editable.revisions[0].sections[0].imageUrls![0] = '/edited.jpg';
    editable.activeRevision!.title = 'Draft';
    editable.availableLanguages[0].label = 'Changed';
    editable.auditTrail[0].message = '';
    editable.guideFields[0].group = 'other';
    expect(service.state()).toEqual(documentState('initial', 5));
    service.applyState('help', editable);
    editable.activeRevision!.title = 'Later draft';
    expect(service.activeRevision()?.title).toBe('Draft');
  });

  it('isolates published section details and bullet points from both editor and adapter changes', async () => {
    const {service, loadState} = setup();
    const saved = documentState('help', 2);
    const section = saved.activeRevision!.sections[0];
    section.details = ['Opening hours'];
    section.points = ['Contact support'];
    loadState.mockResolvedValueOnce(saved);
    const draft = await service.refresh('help');
    draft.activeRevision!.sections[0].details!.push('Unpublished note');
    draft.revisions[0].sections[0].points!.length = 0;
    section.details[0] = 'Changed at source';
    section.points.push('Source edit');
    const published = {details: ['Opening hours'], points: ['Contact support']};
    expect(service.activeRevision()?.sections[0]).toMatchObject(published);
    expect(service.state()?.revisions[0].sections[0]).toMatchObject(published);
    expect(draft.activeRevision!.sections[0].details).toEqual(['Opening hours', 'Unpublished note']);
  });

  it('discards late group documents after switching groups but retains shared privacy consent content', async () => {
    const { loadState, store } = setup();
    const service = TestBed.runInInjectionContext(() => new GroupDocuments());
    TestBed.tick();
    await service.preloadAll();
    await service.loadExplanationState('chat');
    expect(loadState).toHaveBeenCalledWith('privacy', 'hu', undefined, null);
    expect(loadState).toHaveBeenCalledWith('terms', 'hu', undefined, 'first');
    expect(loadState).toHaveBeenCalledWith('explanation', 'hu', 'chat', 'first');
    let complete!: (state: HelpCenterStateDto) => void;
    loadState.mockReturnValueOnce(new Promise<HelpCenterStateDto>(resolve => { complete = resolve; }));
    const previous = service.preload();
    service.group.set('second');
    TestBed.tick();
    expect(service.state()).toBeNull();
    expect(service.termsState()).toBeNull();
    expect(service.explanationState()).toBeNull();
    expect(service.activePrivacyRevision()?.id).toBe('privacy');
    expect(store.activePrivacyRevision()?.id).toBe('privacy');
    loadState.mockResolvedValueOnce(documentState('second-help', 7));
    await service.preload();
    expect(loadState).toHaveBeenLastCalledWith('help', 'hu', undefined, 'second');
    complete(documentState('first-help', 8));
    expect((await previous).activeRevision?.id).toBe('first-help');
    expect(service.activeRevision()?.id).toBe('second-help');
  });

  it('retains the adapter consent choices when callers edit their own copy', async () => {
    const { service, loadPrivacyConsent, savePrivacyConsent } = setup();
    const request = { userId: 'me', revisionId: 'privacy', revisionVersion: 4, approvedOptionalSectionIds: ['updates'] };
    const accepted = { ...request, id: 'me::privacy', source: 'entry', acceptedAtIso: '', updatedAtIso: '' };
    loadPrivacyConsent.mockResolvedValueOnce(null).mockResolvedValueOnce(accepted);
    savePrivacyConsent.mockResolvedValueOnce(accepted);
    expect(await service.loadPrivacyConsent('me', 'privacy', 4)).toBeNull();
    const result = await service.savePrivacyConsent(request);
    expect(savePrivacyConsent).toHaveBeenCalledExactlyOnceWith(request);
    result.approvedOptionalSectionIds.push('marketing');
    const loaded = await service.loadPrivacyConsent('me', 'privacy', 4);
    expect(loadPrivacyConsent).toHaveBeenLastCalledWith('me', 'privacy', 4);
    expect(loaded?.approvedOptionalSectionIds).toEqual(['updates']);
    loaded!.approvedOptionalSectionIds.length = 0;
    expect(accepted.approvedOptionalSectionIds).toEqual(['updates']);
  });
});
