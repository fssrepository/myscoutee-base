import { signal } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import type { HelpCenterRevisionDto } from '../../../contracts/content/content.interface';
import { HelpCenterService } from './help-center.service';
import {
  automaticPrivacyConsentEnabled, canonicalEntryConsentVersion, canonicalPrivacyRevisionId, PrivacyPolicyService
} from './privacy-policy.service';

const acceptedAtIso = '2026-03-16T08:30:00Z';
const revision: HelpCenterRevisionDto = {
  id: 'privacy-default-v1', documentKind: 'privacy', lang: 'en', languageLabel: 'English',
  version: 1, title: 'Privacy', summary: '', description: '', active: true,
  createdAtIso: acceptedAtIso, updatedAtIso: acceptedAtIso, createdByUserId: 'owner', updatedByUserId: 'owner',
  sections: ['required', 'analytics', 'ads'].map(id => ({
    id, title: id, icon: 'policy', blurb: '', contentHtml: '', optional: id !== 'required'
  }))
};
const version = 'privacy:privacy-default-v1:v1';

function setup() {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value)
  });
  const activePrivacyRevision = signal<HelpCenterRevisionDto | null>(null);
  const help = {
    activePrivacyRevision, preload: vi.fn(), applyState: vi.fn(),
    loadPrivacyConsent: vi.fn(), savePrivacyConsent: vi.fn()
  };
  TestBed.configureTestingModule({ providers: [{ provide: HelpCenterService, useValue: help }] });
  return { service: TestBed.inject(PrivacyPolicyService), help, values };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
});

describe('Privacy policy lifecycle', () => {
  it('preloads on demand only, clears the spinner after failures and reuses the active revision', async () => {
    const { service, help } = setup();
    expect(await service.prepareOpen({ lazy: false })).toBeNull();
    expect(help.preload).not.toHaveBeenCalled();
    help.preload.mockRejectedValueOnce(new Error('offline'));
    const failed = service.prepareOpen();
    expect(service.loading()).toBe(true);
    await expect(failed).rejects.toThrow('offline');
    expect(service.loading()).toBe(false);
    expect(service.hasActiveRevision()).toBe(false);
    help.preload.mockImplementationOnce(async () => help.activePrivacyRevision.set(revision));
    expect(await service.prepareOpen()).toBe(revision);
    expect(await service.prepareOpen()).toBe(revision);
    expect(help.preload).toHaveBeenLastCalledWith('privacy');
    expect(help.preload).toHaveBeenCalledTimes(2);
    expect(service.hasActiveRevision()).toBe(true);
    const state = { activeRevision: revision, revisions: [revision], auditTrail: [], availableLanguages: [], guideFields: [] };
    service.applyState(state);
    expect(help.applyState).toHaveBeenCalledExactlyOnceWith('privacy', state);
  });

  it('honors an explicit disabled HTML snapshot without persisting an override', () => {
    const { values } = setup();
    const snapshot = document.createElement('script');
    snapshot.type = 'application/json';
    snapshot.id = 'myscoutee-consent-auto';
    document.head.prepend(snapshot);
    try {
      snapshot.textContent = ' 0 ';
      expect(automaticPrivacyConsentEnabled()).toBe(false);
      snapshot.textContent = '1';
      expect(automaticPrivacyConsentEnabled()).toBe(true);
      expect(values.size).toBe(0);
    } finally {
      snapshot.remove();
    }
  });

  it('canonicalizes only legacy copies of the website v1 policy, preserving the stored response', async () => {
    const { service, help } = setup();
    const legacy = { revisionId: 'community:privacy-default-v1', revisionVersion: 1 };
    help.loadPrivacyConsent.mockResolvedValueOnce(legacy).mockResolvedValueOnce(null);
    const saved = await service.loadConsent('alice', revision.id, 1);
    expect(help.loadPrivacyConsent).toHaveBeenCalledWith('alice', revision.id, 1);
    expect(saved?.revisionId).toBe(revision.id);
    expect(legacy.revisionId).toBe('community:privacy-default-v1');
    expect(await service.loadConsent('bob', revision.id)).toBeNull();
    expect(canonicalPrivacyRevisionId('work:privacy-default-hu-v1')).toBe('privacy-default-hu-v1');
    expect(canonicalEntryConsentVersion('privacy:work:privacy-default-hu-v1:v1')).toBe('privacy:privacy-default-hu-v1:v1');
    expect(canonicalPrivacyRevisionId('community:privacy-default-v2')).toBe('community:privacy-default-v2');
    expect(canonicalEntryConsentVersion('privacy:work:privacy-default-v1:v2')).toBe('privacy:work:privacy-default-v1:v2');
  });

  it('requires a matching policy identifier and a valid current version', () => {
    const { service } = setup();
    expect(service.isPrivacyConsentCurrent(null, revision)).toBe(false);
    expect(service.isPrivacyConsentCurrent({}, revision)).toBe(false);
    expect(service.isPrivacyConsentCurrent({ revisionId: 'different', revisionVersion: 5 }, revision)).toBe(false);
    const saved = { revisionId: ' ' + revision.id + ' ', revisionVersion: 1 };
    expect(service.isPrivacyConsentCurrent(saved, revision)).toBe(true);
    expect(service.isPrivacyConsentCurrent(saved, { ...revision, version: 2 })).toBe(false);
    expect(service.isPrivacyConsentCurrent(saved, { ...revision, version: 0 })).toBe(false);
  });

  it('keeps only optional approvals scoped to this revision and removes duplicates in storage order', () => {
    const { service, values } = setup();
    const choices = ['analytics', 'required', ' ads ', 'analytics', 'obsolete'];
    service.saveEntryOptionalApprovals(revision, choices);
    expect(JSON.parse(values.get(APP_STORAGE_KEYS.optionalPrivacyApprovals)!)).toEqual({
      revisionKey: revision.id + ':v1', approvedSectionIds: ['ads', 'analytics']
    });
    expect(service.hasOptionalPrivacySections(revision)).toBe(true);
    expect(service.hasOptionalPrivacySections({ ...revision, sections: revision.sections.slice(0, 1) })).toBe(false);
    expect(service.filteredSectionIds(new Set(choices), service.optionalPrivacySectionIds(revision.sections))).toEqual(new Set(['analytics']));
    expect(service.loadEntryOptionalApprovals(revision)).toEqual(new Set(['ads', 'analytics']));
    expect(service.loadEntryOptionalApprovals({ ...revision, version: 2 }).size).toBe(0);
    for (const raw of ['{', '{}', JSON.stringify({ revisionKey: revision.id + ':v1', approvedSectionIds: 'ads' })]) {
      values.set(APP_STORAGE_KEYS.optionalPrivacyApprovals, raw);
      expect(service.loadEntryOptionalApprovals(revision).size).toBe(0);
    }
  });

  it('restores only known choices from a legacy list and sorts them only when saving again', () => {
    const { service, values } = setup();
    values.set(APP_STORAGE_KEYS.optionalPrivacyApprovals, JSON.stringify({
      revisionKey: revision.id + ':v1', approvedSectionIds: [' analytics ', null, 'required', 'ads', 'analytics']
    }));
    const restored = Array.from(service.loadEntryOptionalApprovals(revision));
    expect(restored).toEqual(['analytics', 'ads']);
    service.saveEntryOptionalApprovals(revision, restored);
    expect(JSON.parse(values.get(APP_STORAGE_KEYS.optionalPrivacyApprovals)!)).toEqual({
      revisionKey: revision.id + ':v1', approvedSectionIds: ['ads', 'analytics']
    });
  });

  it('imports anonymous consent for a signed-in user only when the stored revision, decision and date match', async () => {
    const { service, help, values } = setup();
    const accepted = { version, accepted: true, acceptedAtIso };
    expect(await service.syncAnonymousEntryConsent('alice', revision)).toBe(false);
    for (const invalid of [
      '{', '{}', JSON.stringify({ ...accepted, accepted: false }),
      JSON.stringify({ ...accepted, version: version + '1' }),
      JSON.stringify({ ...accepted, acceptedAtIso: ' ' }), JSON.stringify({ ...accepted, acceptedAtIso: 123 })
    ]) {
      values.set(APP_STORAGE_KEYS.entryConsent, invalid);
      expect(await service.syncAnonymousEntryConsent('alice', revision)).toBe(false);
    }
    values.set(APP_STORAGE_KEYS.entryConsent, JSON.stringify({ ...accepted, version: 'privacy:work:privacy-default-v1:v1' }));
    expect(await service.syncAnonymousEntryConsent(' ', revision)).toBe(false);
    expect(help.savePrivacyConsent).not.toHaveBeenCalled();
    values.set(APP_STORAGE_KEYS.optionalPrivacyApprovals, JSON.stringify({
      revisionKey: 'work:privacy-default-v1:v1', approvedSectionIds: ['analytics', 'required', 'ads', 'ads', null, 'removed']
    }));
    expect(await service.syncAnonymousEntryConsent(' alice ', revision)).toBe(true);
    expect(help.savePrivacyConsent).toHaveBeenCalledExactlyOnceWith({
      userId: 'alice', source: 'entry', revisionId: revision.id, revisionVersion: 1, approvedOptionalSectionIds: ['ads', 'analytics']
    });
  });

  it('does not invent consent when storage is unavailable or claim a rejected sync succeeded', async () => {
    const { service, values, help } = setup();
    values.set(APP_STORAGE_KEYS.entryConsent, JSON.stringify({ version, accepted: true, acceptedAtIso }));
    help.savePrivacyConsent.mockRejectedValueOnce(new Error('offline'));
    await expect(service.syncAnonymousEntryConsent('alice', revision)).rejects.toThrow('offline');
    expect(values.has(APP_STORAGE_KEYS.entryConsent)).toBe(true);
    vi.stubGlobal('localStorage', undefined);
    expect(await service.syncAnonymousEntryConsent('alice', revision)).toBe(false);
    service.saveEntryOptionalApprovals(revision, ['analytics']);
    expect(service.loadEntryOptionalApprovals(revision).size).toBe(0);
    expect(help.savePrivacyConsent).toHaveBeenCalledOnce();
  });
});
