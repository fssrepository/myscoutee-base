import { HelpRevisions } from './help-revisions';
import type { LocalHelpCenterRepository } from '../../repositories/help/help-center.repository';
import type { HelpCenterDocumentKind } from '../../../../contracts/content/content.interface';
import type { HelpCenterRevisionDto } from '../../../../contracts/content/content.interface';
import type { HelpCenterSectionDto } from '../../../../contracts/content/content.interface';
import { sanitizeHtml } from '../../../../base/html-sanitizer';
import type {
  HelpCenterAuditRecord,
  HelpCenterGuideFieldRecord,
  HelpCenterRevisionRecord,
  HelpCenterTable,
  PrivacyConsentLocalRecord
} from '../../entity/content/content.entity';
import { inject } from '@angular/core';

import { AppUtils } from '../../../../base/app-utils';

import type { HelpCenterAuditEntryDto, HelpCenterStateDto, PrivacyConsentDto, PrivacyConsentSaveRequestDto } from '../../../../contracts';
import { RouteDelayService } from '../../../../base/services/platform/route-delay.service';

import { LocalHelpCenterMapper } from '../../mappers/help/help-center.mapper';

const SEEDED_HELP_IMAGE_REF_PREFIX = 'help-seeded-image:';
const LAZY_HELP_IMAGE_PLACEHOLDER_URL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

export abstract class HelpDocuments extends HelpRevisions {
  protected abstract readonly helpCenterRepository: Pick<LocalHelpCenterRepository,
    'readTable' | 'updateTable' | 'whenReady' | 'accountForUser' | 'flushToIndexedDb'>;
  protected abstract requestContentLang(lang: string | null | undefined): string;

  protected readonly routeDelay = inject(RouteDelayService);

  async loadState(kind: HelpCenterDocumentKind = 'help', lang?: string | null, contextKey?: string | null, groupId: string | null = null): Promise<HelpCenterStateDto> {
    const [state] = await Promise.all([
      this.readState(kind, lang, contextKey, groupId),
      this.routeDelay.waitForRouteDelay(`/${this.normalizeKind(kind)}/active`)
    ]);
    return state;
  }

  async readState(kind: HelpCenterDocumentKind = 'help', lang?: string | null, contextKey?: string | null, groupId: string | null = null): Promise<HelpCenterStateDto> {
    const documentKind = this.normalizeKind(kind);
    const language = this.requestContentLang(lang);
    const context = this.normalizeContextKey(documentKind, contextKey, false);
    await this.helpCenterRepository.whenReady();
    const table = this.table(documentKind === 'privacy' ? null : groupId);
    this.assertBootstrappedState(table, documentKind, language, context);
    return this.stateFromTable(table, documentKind, language, context);
  }

  async loadPrivacyConsent(
    userId: string,
    revisionId: string,
    _revisionVersion?: number
  ): Promise<PrivacyConsentDto | null> {
    await this.helpCenterRepository.whenReady();
    const groupId = null;
    const normalizedUserId = this.helpCenterRepository.accountForUser(userId);
    const normalizedRevisionId = this.nonEmptyText(revisionId, '');
    if (!normalizedUserId || !normalizedRevisionId) {
      return null;
    }
    const table = this.table(groupId);
    const consentId = this.privacyConsentRecordId(normalizedUserId, normalizedRevisionId);
    const consent = table.privacyConsentsById?.[consentId] ?? null;
    if (consent) {
      return LocalHelpCenterMapper.toDto(consent);
    }
    return this.latestPrivacyConsentForUser(table, normalizedUserId);
  }

  async savePrivacyConsent(request: PrivacyConsentSaveRequestDto): Promise<PrivacyConsentDto> {
    await this.helpCenterRepository.whenReady();
    const groupId = null;
    const userId = this.helpCenterRepository.accountForUser(request?.userId ?? '');
    const revisionId = this.nonEmptyText(request?.revisionId, '');
    if (!userId || !revisionId) {
      throw new Error('A user and privacy revision are required to save consent.');
    }
    const table = this.table(groupId);
    const revision = table.revisionsById[revisionId];
    const revisionDto = revision ? LocalHelpCenterMapper.toDto(revision) : null;
    if (!revisionDto || this.revisionKind(revisionDto) !== 'privacy') {
      throw new Error('Privacy revision not found.');
    }
    const id = this.privacyConsentRecordId(userId, revisionId);
    const current = table.privacyConsentsById?.[id] ?? null;
    const nowIso = new Date().toISOString();
    const revisionVersion = Math.max(1, Math.trunc(Number(revisionDto.version || request?.revisionVersion) || 1));
    const currentRevisionVersion = Math.max(0, Math.trunc(Number(current?.revisionVersion) || 0));
    const consent = LocalHelpCenterMapper.toRecord({
      id,
      userId,
      revisionId,
      revisionVersion,
      approvedOptionalSectionIds: this.approvedOptionalSectionIds(request?.approvedOptionalSectionIds, revisionDto),
      acceptedAtIso: currentRevisionVersion >= revisionVersion && current?.acceptedAtIso ? current.acceptedAtIso : nowIso,
      updatedAtIso: nowIso,
      source: this.normalizeConsentSource(request?.source)
    });
    this.helpCenterRepository.updateTable(currentTable => {
      const consentsById = {
        ...(currentTable.privacyConsentsById ?? {}),
        [id]: consent
      };
      return {
        ...currentTable,
        privacyConsentsById: consentsById,
        privacyConsentIds: [...new Set([...(currentTable.privacyConsentIds ?? []), id])]
      };
    }, groupId);
    await Promise.all([
      this.helpCenterRepository.flushToIndexedDb(),
      this.routeDelay.waitForRouteDelay('/privacy/consents')
    ]);
    return LocalHelpCenterMapper.toDto(consent);
  }

  protected assertBootstrappedState(
    table: HelpCenterTable,
    kind: HelpCenterDocumentKind,
    lang: string,
    contextKey: string | null
  ): void {
    if (kind === 'explanation' && !contextKey) {
      return;
    }
    const revisions = this.revisionsForKind(table, kind, lang, contextKey);
    const activeRevisionId = this.activeRevisionId(table, kind, lang, contextKey);
    if (revisions.length > 0 && activeRevisionId && revisions.some(revision => revision.id === activeRevisionId)) {
      return;
    }
    throw new Error(`Demo ${this.documentLabel(kind).toLowerCase()} content is not bootstrapped.`);
  }

  protected table(groupId: string | null = null): HelpCenterTable {
    return this.helpCenterRepository.readTable(groupId);
  }

  protected privacyConsentRecordId(userId: string, revisionId: string): string {
    return `${userId.trim()}::${revisionId.trim()}`;
  }

  protected latestPrivacyConsentForUser(table: HelpCenterTable, userId: string): PrivacyConsentDto | null {
    const consentsById = table.privacyConsentsById ?? {};
    const latest = Object.values(consentsById)
      .filter(consent => consent?.userId?.trim() === userId)
      .sort((left, right) => this.privacyConsentSortValue(right) - this.privacyConsentSortValue(left))[0] ?? null;
    return latest ? LocalHelpCenterMapper.toDto(latest) : null;
  }

  protected privacyConsentSortValue(consent: PrivacyConsentDto | PrivacyConsentLocalRecord): number {
    const updatedAtMs = Date.parse(consent.updatedAtIso || consent.acceptedAtIso || '');
    if (Number.isFinite(updatedAtMs)) {
      return updatedAtMs;
    }
    return Math.max(0, Math.trunc(Number(consent.revisionVersion) || 0));
  }

  protected approvedOptionalSectionIds(
    approvedSectionIds: readonly string[] | null | undefined,
    revision: HelpCenterRevisionDto
  ): string[] {
    const optionalSectionIds = new Set(
      this.normalizeSections(revision.sections, 'privacy')
        .filter(section => section.optional === true)
        .map(section => section.id)
    );
    return Array.from(new Set(
      (Array.isArray(approvedSectionIds) ? approvedSectionIds : [])
        .map(sectionId => `${sectionId ?? ''}`.trim())
        .filter(sectionId => optionalSectionIds.has(sectionId))
    )).sort(AppUtils.compareCodeUnits);
  }

  protected stateFromTable(table: HelpCenterTable, kind: HelpCenterDocumentKind, lang = 'en', contextKey?: string | null, admin = false): HelpCenterStateDto {
    const language = this.normalizeLang(lang);
    const context = this.normalizeContextKey(kind, contextKey, false);
    const activeRevisionId = this.activeRevisionId(table, kind, language, context);
    const activeRecord = activeRevisionId ? table.revisionsById[activeRevisionId] : undefined;
    const source = !admin && kind === 'explanation'
      ? (activeRecord ? [LocalHelpCenterMapper.toDto(activeRecord)] : [])
      : this.revisionsForState(table, kind, language, context);
    const revisions = source
      .filter(revision => !admin || !revision.isSystem)
      .map(revision => this.cloneRevision(revision, kind))
      .sort((left, right) => right.version - left.version);
    const activeRevision = activeRevisionId
      ? revisions.find(revision => revision.id === activeRevisionId) ?? null
      : null;
    const auditTrail = table.auditIds
      .map(id => table.auditById[id])
      .filter((entry): entry is HelpCenterAuditRecord => Boolean(entry))
      .map(entry => LocalHelpCenterMapper.toDto(entry))
      .filter(entry => this.auditKind(entry) === kind)
      .filter(entry => !admin || !table.revisionsById[entry.revisionId ?? '']?.isSystem)
      .map(entry => {
        const entryLang = this.normalizeLang(entry.lang);
        return { ...entry, documentKind: kind, lang: entryLang, languageLabel: this.languageLabel(entryLang) };
      })
      .sort((left, right) => right.createdAtIso.localeCompare(left.createdAtIso));
    return {
      activeRevision: activeRevision ? this.cloneRevision(activeRevision, kind) : null,
      revisions,
      auditTrail: auditTrail.filter(entry => this.normalizeLang(entry.lang) === language),
      availableLanguages: this.availableLanguages(),
      guideFields: kind === 'explanation' && context
        ? (table.guideFieldIds ?? [])
          .map(id => table.guideFieldsById?.[id])
          .filter((field): field is HelpCenterGuideFieldRecord => field !== undefined && field.screenKey === context)
          .map(field => ({ ...field }))
        : []
    };
  }

  protected revisionsForState(table: HelpCenterTable, kind: HelpCenterDocumentKind, lang = 'en', contextKey?: string | null): HelpCenterRevisionDto[] {
    const language = this.normalizeLang(lang);
    if (kind === 'explanation' && this.normalizeContextKey(kind, contextKey, false)) {
      return this.revisionsForKind(table, kind, language, null);
    }
    return this.revisionsForKind(table, kind, language, contextKey);
  }

  protected activeRevisionId(table: HelpCenterTable, kind: HelpCenterDocumentKind, lang = 'en', contextKey?: string | null): string | null {
    const language = this.normalizeLang(lang);
    const context = this.normalizeContextKey(kind, contextKey, false);
    if (kind === 'explanation' && !context) {
      return null;
    }
    const activeKey = this.activeRevisionKey(kind, language, context);
    if (table.activeRevisionIdsByKind && activeKey in table.activeRevisionIdsByKind) {
      return table.activeRevisionIdsByKind[activeKey] ?? null;
    }
    if (language === 'en' && table.activeRevisionIdsByKind && kind in table.activeRevisionIdsByKind) {
      return table.activeRevisionIdsByKind[kind] ?? null;
    }
    if (kind === 'help' && language === 'en') {
      return table.activeRevisionId ?? null;
    }
    return this.revisionsForKind(table, kind, language, context).find(revision => revision.active)?.id ?? null;
  }

  protected normalizeSections(sections: readonly HelpCenterSectionDto[], kind: HelpCenterDocumentKind): HelpCenterSectionDto[] {
    const seenIds = new Set<string>();
    return (Array.isArray(sections) ? sections : [])
      .map((section, index) => this.normalizeSection(section, index, seenIds, kind))
      .filter((section): section is HelpCenterSectionDto => section !== null);
  }

  protected normalizeSection(
    section: HelpCenterSectionDto,
    index: number,
    seenIds: Set<string>,
    kind: HelpCenterDocumentKind
  ): HelpCenterSectionDto | null {
    const title = this.nonEmptyText(section?.title, `${this.documentLabel(kind)} section ${index + 1}`);
    const baseId = this.slugify(section?.id || title) || `section-${index + 1}`;
    let id = baseId;
    let duplicateIndex = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${duplicateIndex++}`;
    }
    seenIds.add(id);
    const contentHtml = this.normalizeHtml(section?.contentHtml || this.htmlFromLegacySection(section));
    if (!contentHtml.trim()) {
      return null;
    }
    return {
      id,
      icon: this.nonEmptyText(section?.icon, this.defaultSectionIcon(kind)),
      title,
      blurb: this.nonEmptyText(section?.blurb, ''),
      contentHtml,
      imageUrls: this.normalizeImageUrls(section?.imageUrls),
      panelSpan: this.normalizePanelSpan(section?.panelSpan),
      optional: kind === 'privacy' && section?.optional === true,
      guideStepId: kind === 'explanation' ? (section?.guideStepId?.trim() || null) : null
    };
  }

  protected normalizePanelSpan(value: string | null | undefined): HelpCenterSectionDto['panelSpan'] { return this.content.normalizePanelSpan(value); }

  protected normalizeImageUrls(imageUrls: readonly string[] | null | undefined, limit = 8): string[] { return this.content.normalizeImageUrls(imageUrls, limit); }

  protected htmlFromLegacySection(section: HelpCenterSectionDto | null | undefined): string {
    const details = Array.isArray(section?.details) ? section.details : [];
    const points = Array.isArray(section?.points) ? section.points : [];
    return [
      section?.blurb ? `<p><strong>${this.escapeHtml(section.blurb)}</strong></p>` : '',
      ...details.map(detail => `<p>${this.escapeHtml(detail)}</p>`),
      points.length
        ? `<ul>${points.map(point => `<li>${this.escapeHtml(point)}</li>`).join('')}</ul>`
        : ''
    ].join('');
  }

  protected normalizeHtml(value: string): string {
    return sanitizeHtml(this.normalizeSeededImageRefsInHtml(`${value ?? ''}`));
  }

  protected normalizeSeededImageRefsInHtml(value: string | null | undefined): string {
    return `${value ?? ''}`.replace(/<img\b[^>]*>/gi, tag => this.normalizeSeededImageTag(tag));
  }

  protected normalizeSeededImageTag(tag: string): string {
    const srcMatch = /\ssrc\s*=\s*(["'])(.*?)\1/i.exec(tag);
    const dataLazyMatch = /\sdata-lazy-src\s*=\s*(["'])(.*?)\1/i.exec(tag);
    const lazySource = dataLazyMatch && this.isSeededHelpImageRef(dataLazyMatch[2])
      ? dataLazyMatch[2].trim()
      : srcMatch && this.isSeededHelpImageRef(srcMatch[2])
        ? srcMatch[2].trim()
        : this.seededHelpImageRefFromPlaceholder(srcMatch?.[2]);
    if (!lazySource) {
      return tag;
    }
    const nextSourceAttrs = ` src="${this.escapeHtml(this.lazyImagePlaceholderSrc(lazySource))}"`;
    const withoutLazySource = tag
      .replace(/\sdata-lazy-src\s*=\s*(["']).*?\1/gi, '')
      .replace(/\sdata-i18n-svg\s*=\s*(["']).*?\1/gi, '');
    if (!srcMatch) {
      return withoutLazySource.replace(/<img\b/i, `<img${nextSourceAttrs}`);
    }
    return withoutLazySource.replace(/\ssrc\s*=\s*(["']).*?\1/i, nextSourceAttrs);
  }

  protected isSeededHelpImageRef(value: string | null | undefined): boolean {
    return `${value ?? ''}`.trim().startsWith(SEEDED_HELP_IMAGE_REF_PREFIX);
  }

  protected lazyImagePlaceholderSrc(imageUrl: string): string {
    return `${LAZY_HELP_IMAGE_PLACEHOLDER_URL}#lazy-src=${encodeURIComponent(imageUrl)}`;
  }

  protected seededHelpImageRefFromPlaceholder(value: string | null | undefined): string {
    const src = `${value ?? ''}`.trim();
    if (!src.startsWith(LAZY_HELP_IMAGE_PLACEHOLDER_URL)) {
      return '';
    }
    const marker = '#lazy-src=';
    const markerIndex = src.indexOf(marker);
    if (markerIndex < 0) {
      return '';
    }
    try {
      const decoded = decodeURIComponent(src.slice(markerIndex + marker.length)).trim();
      return this.isSeededHelpImageRef(decoded) ? decoded : '';
    } catch {
      return '';
    }
  }

  protected escapeHtml(value: string): string {
    return `${value ?? ''}`
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  protected cloneRevision(revision: HelpCenterRevisionDto, kind = this.revisionKind(revision)): HelpCenterRevisionDto {
    const lang = this.revisionLang(revision);
    return {
      ...revision,
      documentKind: kind,
      contextKey: this.revisionContextKey(revision),
      lang,
      languageLabel: this.languageLabel(lang),
      description: this.nonEmptyText(revision.description, this.defaultDescription(kind, lang)),
      headerColor: this.normalizeHeaderColor(revision.headerColor),
      presentation: kind === 'explanation' && revision.presentation === 'tour' ? 'tour' : 'document',
      sections: this.normalizeSections(revision.sections, kind)
    };
  }

  protected defaultDescription(kind: HelpCenterDocumentKind, lang = 'en'): string {
    return this.content.defaultDescription(kind, lang);
  }

  protected normalizeHeaderColor(value: string | null | undefined): HelpCenterRevisionDto['headerColor'] {
    return AppUtils.enumValue(value, this.catalog.helpCenterHeaderColors, 'amber');
  }

  protected documentLabel(kind: HelpCenterDocumentKind): string {
    return this.content.documentLabel(kind);
  }

  protected defaultSectionIcon(kind: HelpCenterDocumentKind): string {
    return this.content.defaultSectionIcon(kind);
  }

  protected auditKind(entry: HelpCenterAuditEntryDto | null | undefined): HelpCenterDocumentKind {
    return this.normalizeKind(entry?.documentKind);
  }

  protected browserLanguage(): string { return this.content.browserLanguage(); }

  protected supportedContentLang(lang: string | null | undefined): string | null {
    const requested = this.normalizeRequestLanguage(lang);
    return this.availableLanguages().some(language => language.lang === requested) ? requested : null;
  }

  protected normalizeRequestLanguage(lang: string | null | undefined): string { return this.content.normalizeRequestLanguage(lang); }

  protected normalizeConsentSource(source: string | null | undefined): PrivacyConsentDto['source'] {
    return source === 'entry' ? 'entry' : 'settings';
  }

  protected nonEmptyText(value: string | null | undefined, fallback: string): string {
    const normalized = `${value ?? ''}`.trim();
    return normalized || fallback;
  }

  protected slugify(value: string): string {
    return AppUtils.trimCharacters(`${value ?? ''}`
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-'), "-");
  }
}
