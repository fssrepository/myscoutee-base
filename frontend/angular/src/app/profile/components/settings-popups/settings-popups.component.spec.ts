import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_PROFILE, FIREBASE_DEPLOYMENT } from '@common/app/shared/core/base/application-services';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { ProfileStore } from '@common/app/shared/ui/context/stores/profile/profile.store';
import { DocumentViewerComponent } from '../../../shared/ui/components/document-viewer';
import { ProfileSettingsPopupsComponent } from './settings-popups.component';

const policy = {
  id: 'policy', version: 3, summary: 'Privacy policy', sections: [
    { id: 'required', title: 'Required', contentHtml: '<p>Required information</p>' },
    { id: 'z', title: 'Optional Z', optional: true },
    { id: 'a', title: 'Optional A', optional: true }
  ]
};
const consent = { revisionId: policy.id, revisionVersion: policy.version, approvedOptionalSectionIds: ['a'] };

function settings() {
  const activeUserId = signal('member');
  const revision = signal<typeof policy | null>(policy);
  const help = signal({ ...policy, summary: 'Guide', headerColor: 'amber' });
  const terms = signal<typeof policy | null>(null);
  const load = vi.fn().mockResolvedValue(null);
  const save = vi.fn().mockResolvedValue(consent);
  TestBed.configureTestingModule({ providers: [
    { provide: ACTIVE_PROFILE, useValue: { activeUserId } },
    { provide: FIREBASE_DEPLOYMENT, useValue: {
      branding: signal({ productName: 'Community' }), privacyContact: signal(null)
    } },
    { provide: ActivatedRoute, useValue: { snapshot: { data: {} } } },
    { provide: I18nService, useValue: {
      revision: signal(0), currentLanguage: () => 'en',
      translate: (key: string) => key, translateParams: (key: string) => key
    } },
    { provide: HelpCenterService, useValue: {
      activePrivacyRevision: revision, activePrivacyVersionLabel: computed(() => revision() ? 'v' + revision()!.version : ''),
      activeRevision: help, activeVersionLabel: signal('v2'),
      activeTermsRevision: terms, activeTermsVersionLabel: signal('v1'),
      loadPrivacyConsent: load, savePrivacyConsent: save
    } }
  ] });
  const profile = TestBed.inject(ProfileStore);
  const fixture = TestBed.createComponent(ProfileSettingsPopupsComponent);
  const saved = vi.fn();
  fixture.componentInstance.privacySaved.subscribe(saved);
  const viewer = (): DocumentViewerComponent => fixture.debugElement.query(By.directive(DocumentViewerComponent)).componentInstance;
  const config = () => viewer().config()!;
  const action = () => config().actions![0];
  const submit = (selectedSectionIds: string[], id = 'settings-privacy-save') => {
    viewer().action.emit({ id, action: action(), selectedSectionIds, sourceEvent: new Event('click') });
    fixture.detectChanges();
  };
  const open = (popup: 'help' | 'terms' | 'privacy' = 'privacy') => {
    profile.openSettingsPopup(popup);
    fixture.detectChanges();
  };
  const settle = async () => {
    // The consent service resolves outside Angular's pending task queue.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { fixture, profile, activeUserId, revision, help, terms, load, save, saved, config, action, open, submit, settle };
}

describe('Profile settings documents', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('switches between help and terms without requesting private choices', () => {
    const { profile, fixture, help, terms, config, open, load } = settings();
    open('help');
    expect(config()).toMatchObject({ open: true, shell: 'popup', title: 'Guide', headerPalette: 'teal', versionLabel: 'v2' });
    help.set({ ...help(), headerColor: 'violet' });
    fixture.detectChanges();
    expect(config().headerPalette).toBe('violet');
    config().onClose!();
    expect(profile.settingsPopup()).toBeNull();
    open('terms');
    expect(config()).toMatchObject({ loading: true, loadingLabel: 'terms.document.loading', title: 'terms.document.title' });
    terms.set({ ...policy, summary: 'Terms' });
    fixture.detectChanges();
    expect(config()).toMatchObject({ title: 'Terms', description: 'document.terms.description', loading: false });
    expect(fixture.nativeElement.textContent).toContain('Terms');
    config().onClose!();
    expect(profile.settingsPopup()).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('keeps required privacy open on Escape and close, but releases an ordinary popup', async () => {
    const { fixture, profile, open, settle, config } = settings();
    const escape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    escape();
    expect(profile.settingsPopup()).toBeNull();
    profile.requirePrivacyConsent('policy:v3');
    open();
    await settle();
    expect(config().closeOnBackdrop).toBe(false);
    escape();
    config().onClose!();
    expect(profile.settingsPopup()).toBe('privacy');
    profile.clearPrivacyConsentRequirement();
    fixture.detectChanges();
    expect(config().closeOnBackdrop).toBe(true);
    escape();
    expect(profile.settingsPopup()).toBeNull();
  });

  it('loads the explicit account once per revision and filters retired or mandatory selections', async () => {
    const { fixture, open, settle, load, revision, config, action } = settings();
    fixture.componentRef.setInput('accountId', 'destination');
    load.mockResolvedValue({ ...consent, approvedOptionalSectionIds: ['a', 'removed', 'required'] });
    open();
    await settle();
    expect(load).toHaveBeenCalledExactlyOnceWith('destination', 'policy', 3);
    expect(config().selectedSectionIds).toEqual(['a']);
    expect(config().sections[0]).toMatchObject({ toggleable: false, selected: false });
    expect(config().sections[2]).toMatchObject({ toggleable: true, selected: true });
    expect(action()).toMatchObject({ label: 'privacy.preferences.save', visible: 'dirty', disabled: false });
    revision.set({ ...policy, summary: 'Updated text' });
    fixture.detectChanges();
    expect(load).toHaveBeenCalledOnce();
    revision.set({ ...policy, version: 4 });
    fixture.detectChanges();
    await settle();
    expect(load).toHaveBeenLastCalledWith('destination', 'policy', 4);
    expect(action()).toMatchObject({ label: 'privacy.preferences.approve', visible: true });
  });

  it('does not load or save without a published revision and an account', async () => {
    const { fixture, revision, activeUserId, open, settle, config, action, load, submit, save } = settings();
    revision.set(null);
    open();
    expect(config().loading).toBe(true);
    expect(action().visible).toBe(false);
    submit([]);
    activeUserId.set('');
    revision.set(policy);
    fixture.detectChanges();
    submit(['a']);
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    activeUserId.set('member');
    load.mockResolvedValue(consent);
    revision.set({ ...policy, sections: [policy.sections[0]] });
    fixture.detectChanges();
    await settle();
    expect(action().visible).toBe(false);
  });

  it.each(['resolve', 'reject'])('ignores a previous account load that finishes late (%s)', async outcome => {
    const { fixture, open, activeUserId, config, action, load, submit, save, settle } = settings();
    let complete!: () => void;
    load.mockReturnValueOnce(new Promise((resolve, reject) => {
      complete = () => outcome === 'resolve'
        ? resolve({ ...consent, approvedOptionalSectionIds: ['z'] }) : reject(new Error('offline'));
    })).mockResolvedValueOnce(consent);
    open();
    expect(action().disabled).toBe(true);
    submit(['z']);
    expect(save).not.toHaveBeenCalled();
    activeUserId.set('next');
    fixture.detectChanges();
    await settle();
    expect(load).toHaveBeenLastCalledWith('next', policy.id, policy.version);
    expect(config().selectedSectionIds).toEqual(['a']);
    complete();
    await settle();
    expect(config().selectedSectionIds).toEqual(['a']);
    expect(config().statusTone).toBe('default');
  });

  it('saves only unique optional IDs and releases required consent after acknowledgement', async () => {
    const { fixture, profile, saved, save, action, submit, open, settle } = settings();
    profile.requirePrivacyConsent('policy:v3');
    let complete!: () => void;
    save.mockReturnValueOnce(new Promise(resolve => { complete = () => resolve(consent); }));
    open();
    await settle();
    submit(['z'], 'unrelated');
    expect(save).not.toHaveBeenCalled();
    submit(['z', 'a', 'required', 'retired', 'a']);
    expect(action()).toMatchObject({ label: 'saving', disabled: true, progress: { state: 'loading' } });
    submit([]);
    expect(save).toHaveBeenCalledExactlyOnceWith({
      userId: 'member', revisionId: 'policy', revisionVersion: 3, source: 'settings', approvedOptionalSectionIds: ['a', 'z']
    });
    expect(saved).not.toHaveBeenCalled();
    expect(profile.privacyConsentRequired()).toBe(true);
    complete();
    await settle();
    expect(saved).toHaveBeenCalledExactlyOnceWith(true);
    expect(profile.privacyConsentRequired()).toBe(false);
    expect(profile.settingsPopup()).toBeNull();
    expect(fixture.nativeElement.querySelector('app-document-viewer')).toBeNull();
  });

  it('keeps failed choices editable and retries without dropping the consent requirement', async () => {
    const { profile, config, saved, save, load, submit, action, open, settle } = settings();
    profile.requirePrivacyConsent('policy:v3');
    load.mockRejectedValueOnce(new Error('offline'));
    save.mockRejectedValueOnce(new Error('offline'));
    open();
    await settle();
    expect(config()).toMatchObject({ statusTone: 'error', statusMessage: 'Privacy choices could not be loaded.' });
    submit(['a']);
    await settle();
    expect(config()).toMatchObject({ statusTone: 'error', statusMessage: 'Privacy choices could not be saved.' });
    expect(action().disabled).toBe(false);
    expect(saved).not.toHaveBeenCalled();
    expect(profile.privacyConsentRequired()).toBe(true);
    submit(['a']);
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
    expect(saved).toHaveBeenCalledExactlyOnceWith(true);
    expect(profile.settingsPopup()).toBeNull();
  });
});
