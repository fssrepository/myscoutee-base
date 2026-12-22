import type { HelpCenterRevisionDto } from '../../../contracts/content/content.interface';
import type { HelpCenterSectionDto } from '../../../contracts/content/content.interface';
import { AppUtils } from '../../app-utils';
import { Injectable, computed, inject, signal } from '@angular/core';


import type { EntryConsentStateDto, HelpCenterStateDto, PrivacyConsentDto, PrivacyConsentSaveRequestDto } from '../../../contracts';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { HelpCenterService } from './help-center.service';

// Read the nginx HTML snapshot without another request or persisted preference.
export function automaticPrivacyConsentEnabled(): boolean {
  return typeof document === 'undefined'
    || document.getElementById('myscoutee-consent-auto')?.textContent?.trim() !== '0';
}

/** These v1 records were byte-identical copies of the website policy. */
export function canonicalPrivacyRevisionId(id: string): string {
  return id.replace(/^(work|community):(privacy-default(?:-hu)?-v1)$/, '$2');
}
export function canonicalEntryConsentVersion(version: string): string {
  return version.replace(/^privacy:(work|community):(privacy-default(?:-hu)?-v1:v1)$/, 'privacy:$2');
}

export interface PrivacyPolicyOpenOptions {
  lazy?: boolean;
}

@Injectable({
  providedIn: 'root'
})
export class PrivacyPolicyService {
  private static readonly ENTRY_CONSENT_KEY = APP_STORAGE_KEYS.entryConsent;
  private static readonly OPTIONAL_PRIVACY_APPROVAL_KEY = APP_STORAGE_KEYS.optionalPrivacyApprovals;

  private readonly helpCenter = inject(HelpCenterService);
  private readonly loadingRef = signal(false);

  readonly loading = this.loadingRef.asReadonly();
  readonly state = this.helpCenter.privacyState;
  readonly activeRevision = computed<HelpCenterRevisionDto | null>(() => this.helpCenter.activePrivacyRevision());
  readonly hasActiveRevision = computed(() => Boolean(this.activeRevision()));
  readonly activeVersionLabel = this.helpCenter.activePrivacyVersionLabel;

  async prepareOpen(options: PrivacyPolicyOpenOptions = {}): Promise<HelpCenterRevisionDto | null> {
    const lazy = options.lazy !== false;
    const current = this.activeRevision();
    if (current || !lazy) {
      return current;
    }
    this.loadingRef.set(true);
    try {
      await this.helpCenter.preload('privacy');
      return this.activeRevision();
    } finally {
      this.loadingRef.set(false);
    }
  }

  applyState(state: HelpCenterStateDto): void {
    this.helpCenter.applyState('privacy', state);
  }

  async loadConsent(userId: string, revisionId: string, revisionVersion?: number): Promise<PrivacyConsentDto | null> {
    const consent = await this.helpCenter.loadPrivacyConsent(userId, revisionId, revisionVersion);
    return consent ? { ...consent, revisionId: canonicalPrivacyRevisionId(consent.revisionId) } : null;
  }

  async saveConsent(request: PrivacyConsentSaveRequestDto): Promise<PrivacyConsentDto> {
    return this.helpCenter.savePrivacyConsent(request);
  }

  async syncAnonymousEntryConsent(userId: string, revision: HelpCenterRevisionDto): Promise<boolean> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId || !this.loadAnonymousEntryConsent(revision)) {
      return false;
    }
    await this.saveConsent({
      userId: normalizedUserId,
      revisionId: revision.id,
      revisionVersion: revision.version,
      approvedOptionalSectionIds: Array.from(this.loadEntryOptionalApprovals(revision)).sort(AppUtils.compareCodeUnits),
      source: 'entry'
    });
    return true;
  }

  loadEntryOptionalApprovals(revision: HelpCenterRevisionDto): Set<string> {
    if (typeof localStorage === 'undefined') {
      return new Set();
    }
    try {
      const raw = localStorage.getItem(PrivacyPolicyService.OPTIONAL_PRIVACY_APPROVAL_KEY);
      const parsed = raw ? JSON.parse(raw) as { revisionKey?: unknown; approvedSectionIds?: unknown } : null;
      if (!parsed || canonicalEntryConsentVersion(`privacy:${parsed.revisionKey}`) !== `privacy:${this.revisionKey(revision)}` || !Array.isArray(parsed.approvedSectionIds)) {
        return new Set();
      }
      const optionalSectionIds = this.optionalPrivacySectionIds(revision.sections);
      return new Set(
        parsed.approvedSectionIds
          .map(sectionId => `${sectionId ?? ''}`.trim())
          .filter(sectionId => optionalSectionIds.has(sectionId))
      );
    } catch {
      return new Set();
    }
  }

  saveEntryOptionalApprovals(revision: HelpCenterRevisionDto, approvedSectionIds: readonly string[]): void {
    if (typeof localStorage === 'undefined') {
      return;
    }
    const optionalSectionIds = this.optionalPrivacySectionIds(revision.sections);
    const normalizedIds = Array.from(new Set(
      approvedSectionIds
        .map(sectionId => `${sectionId ?? ''}`.trim())
        .filter(sectionId => optionalSectionIds.has(sectionId))
    )).sort(AppUtils.compareCodeUnits);
    localStorage.setItem(PrivacyPolicyService.OPTIONAL_PRIVACY_APPROVAL_KEY, JSON.stringify({
      revisionKey: this.revisionKey(revision),
      approvedSectionIds: normalizedIds
    }));
  }

  revisionKey(revision: HelpCenterRevisionDto): string {
    return `${revision.id}:v${revision.version}`;
  }

  private loadAnonymousEntryConsent(revision: HelpCenterRevisionDto): EntryConsentStateDto | null {
    if (typeof localStorage === 'undefined') {
      return null;
    }
    const raw = localStorage.getItem(PrivacyPolicyService.ENTRY_CONSENT_KEY);
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<EntryConsentStateDto>;
      if (
        canonicalEntryConsentVersion(parsed.version ?? '') !== this.entryConsentVersion(revision) ||
        parsed.accepted !== true ||
        typeof parsed.acceptedAtIso !== 'string' ||
        parsed.acceptedAtIso.trim().length === 0
      ) {
        return null;
      }
      return {
        version: this.entryConsentVersion(revision),
        accepted: true,
        acceptedAtIso: parsed.acceptedAtIso
      };
    } catch {
      return null;
    }
  }

  private entryConsentVersion(revision: HelpCenterRevisionDto): string {
    return `privacy:${this.revisionKey(revision)}`;
  }

  filteredSectionIds(source: ReadonlySet<string>, allowedIds: ReadonlySet<string>): Set<string> {
    return new Set(Array.from(source).filter(sectionId => allowedIds.has(sectionId)));
  }

  optionalPrivacySectionIds(sections: readonly HelpCenterSectionDto[]): Set<string> {
    return new Set(sections.filter(section => section.optional === true).map(section => section.id));
  }

  hasOptionalPrivacySections(revision: HelpCenterRevisionDto): boolean {
    return revision.sections.some(section => section.optional === true);
  }

  isPrivacyConsentCurrent(
    consent: { revisionId?: string | null; revisionVersion?: number | null } | null,
    revision: HelpCenterRevisionDto
  ): boolean {
    if (!consent) {
      return false;
    }
    const consentRevisionId = `${consent.revisionId ?? ''}`.trim();
    const consentVersion = Math.trunc(Number(consent.revisionVersion) || 0);
    const currentVersion = Math.trunc(Number(revision.version) || 0);
    return consentRevisionId === revision.id && consentVersion >= currentVersion && currentVersion > 0;
  }
}
