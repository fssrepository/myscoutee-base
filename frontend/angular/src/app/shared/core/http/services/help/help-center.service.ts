import type { HelpCenterDocumentKind } from '../../../contracts/content/content.interface';
import type { HelpCenterRevisionDto } from '../../../contracts/content/content.interface';
import type { HelpCenterSectionDto } from '../../../contracts/content/content.interface';
import { HelpCenterContentBuilder } from '../../../base/builders/help/help-center-content.builder';
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';

import { environment } from '../../../../../../environments/environment';
import { AppUtils } from '../../../base/app-utils';
import { APP_STATIC_DATA } from '../../../common/app-static-data';

import type { ContentLanguage, HelpCenterAuditEntryDto, HelpCenterStateDto, PrivacyConsentDto, PrivacyConsentSaveRequestDto } from '../../../contracts';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';

@Injectable({ providedIn: 'root' })
export class HttpHelpCenterService {
  protected readonly content = HelpCenterContentBuilder;
  protected readonly surfaces = APP_STATIC_DATA.explainableSurfaces;
  protected readonly descriptions = APP_STATIC_DATA.documentDescriptionsByLang.en;
  protected readonly http = inject(HttpClient);

  protected readonly routeDelay = inject(RouteDelayService);

  protected readonly apiBaseUrl = environment.apiBaseUrl ?? '/api';

  async loadState(kind: HelpCenterDocumentKind = 'help', lang?: string | null, contextKey?: string | null, groupId: string | null = null): Promise<HelpCenterStateDto> {
    const documentKind = this.normalizeKind(kind);
    const requestLang = this.requestLang(lang);
    const params: Record<string, string> = { lang: requestLang, ...(groupId && documentKind !== 'privacy' ? { baseGroupId: groupId } : {}) };
    const context = this.normalizeContextKey(documentKind, contextKey);
    if (context) {
      params['contextKey'] = context;
    }
    const route = `/${documentKind}/active`;
    const response = await this.routeDelay.withRequestTimeout(route, this.http
      .get<Partial<HelpCenterStateDto> | null>(`${this.apiBaseUrl}/${documentKind}/active`, {
        params
      })
      .toPromise(), 'Help center request timed out.');
    return this.normalizeState(response, documentKind);
  }

  async loadPrivacyConsent(
    userId: string,
    revisionId: string,
    revisionVersion?: number
  ): Promise<PrivacyConsentDto | null> {
    const normalizedUserId = userId.trim();
    const normalizedRevisionId = revisionId.trim();
    if (!normalizedUserId || !normalizedRevisionId) {
      return null;
    }
    const minimumRevisionVersion = Math.trunc(Number(revisionVersion) || 0);
    const route = '/privacy/consents';
    const response = await this.routeDelay.withRequestTimeout(route, this.http
      .get<Partial<PrivacyConsentDto> | null>(`${this.apiBaseUrl}/privacy/consents`, {
        params: {
          userId: normalizedUserId,
          revisionId: normalizedRevisionId,
          ...(minimumRevisionVersion > 0 ? { revisionVersion: `${minimumRevisionVersion}` } : {})
        }
      })
      .toPromise(), 'Help center request timed out.');
    return this.normalizePrivacyConsent(response);
  }

  async savePrivacyConsent(request: PrivacyConsentSaveRequestDto): Promise<PrivacyConsentDto> {
    const route = '/privacy/consents';
    const response = await this.routeDelay.withRequestTimeout(route, this.http
      .post<Partial<PrivacyConsentDto> | null>(`${this.apiBaseUrl}/privacy/consents`, request)
      .toPromise(), 'Help center request timed out.');
    const consent = this.normalizePrivacyConsent(response);
    if (!consent) {
      throw new Error('Privacy consent could not be saved.');
    }
    return consent;
  }

  normalizeExternalState(response: Partial<HelpCenterStateDto> | null | undefined, kind: HelpCenterDocumentKind = 'help'): HelpCenterStateDto {
    return this.normalizeState(response, this.normalizeKind(kind));
  }

  protected normalizeState(response: Partial<HelpCenterStateDto> | null | undefined, kind: HelpCenterDocumentKind): HelpCenterStateDto {
    const revisions = Array.isArray(response?.revisions)
      ? response.revisions.map(revision => this.normalizeRevision(revision, kind)).filter((revision): revision is HelpCenterRevisionDto => Boolean(revision))
      : [];
    const activeRevision = response?.activeRevision
      ? this.normalizeRevision(response.activeRevision, kind)
      : null;
    const auditTrail = Array.isArray(response?.auditTrail)
      ? response.auditTrail.map(entry => this.normalizeAudit(entry, kind)).filter((entry): entry is HelpCenterAuditEntryDto => Boolean(entry))
      : [];
    return {
      activeRevision,
      revisions: revisions.sort((left, right) => right.version - left.version),
      auditTrail: auditTrail.sort((left, right) => right.createdAtIso.localeCompare(left.createdAtIso)),
      availableLanguages: this.normalizeAvailableLanguages(response?.availableLanguages),
      guideFields: Array.isArray(response?.guideFields)
        ? response.guideFields.map(field => ({
            id: `${field?.id ?? ''}`.trim(),
            screenKey: `${field?.screenKey ?? ''}`.trim(),
            group: `${field?.group ?? ''}`.trim(),
            i18nKey: `${field?.i18nKey ?? ''}`.trim(),
            order: Math.max(0, Math.trunc(Number(field?.order) || 0))
          })).filter(field => field.id && field.screenKey && field.group && field.i18nKey)
        : []
    };
  }

  private normalizeRevision(value: Partial<HelpCenterRevisionDto> | null | undefined, kind: HelpCenterDocumentKind): HelpCenterRevisionDto | null {
    const id = `${value?.id ?? ''}`.trim();
    const version = Math.max(0, Math.trunc(Number(value?.version) || 0));
    if (!id || version <= 0) {
      return null;
    }
    return {
      id,
      documentKind: kind,
      contextKey: this.normalizeContextKey(kind, value?.contextKey),
      isSystem: value?.isSystem === true,
      lang: this.content.normalizeLang(value?.lang),
      languageLabel: this.languageLabel(value?.lang, value?.languageLabel),
      version,
      title: `${value?.title ?? `${this.content.documentLabel(kind)} revision v${version}`}`.trim(),
      summary: `${value?.summary ?? ''}`.trim(),
      description: `${value?.description ?? ''}`.trim()
        || this.descriptions[kind],
      headerColor: this.normalizeHeaderColor(value?.headerColor),
      presentation: kind === 'explanation' && value?.presentation === 'tour' ? 'tour' : 'document',
      sections: Array.isArray(value?.sections)
        ? value.sections.map(section => this.normalizeSection(section)).filter((section): section is HelpCenterSectionDto => Boolean(section))
        : [],
      active: value?.active === true,
      createdAtIso: `${value?.createdAtIso ?? ''}`.trim(),
      createdByUserId: `${value?.createdByUserId ?? ''}`.trim(),
      updatedAtIso: `${value?.updatedAtIso ?? value?.createdAtIso ?? ''}`.trim(),
      updatedByUserId: `${value?.updatedByUserId ?? value?.createdByUserId ?? ''}`.trim()
    };
  }

  private normalizeSection(value: Partial<HelpCenterSectionDto> | null | undefined): HelpCenterSectionDto | null {
    const id = `${value?.id ?? ''}`.trim();
    const title = `${value?.title ?? ''}`.trim();
    const contentHtml = `${value?.contentHtml ?? ''}`.trim();
    if (!id || !title || !contentHtml) {
      return null;
    }
    return {
      id,
      guideStepId: `${value?.guideStepId ?? ''}`.trim() || undefined,
      icon: `${value?.icon ?? 'help_outline'}`.trim() || 'help_outline',
      title,
      blurb: `${value?.blurb ?? ''}`.trim(),
      contentHtml,
      imageUrls: this.content.normalizeImageUrls(value?.imageUrls),
      panelSpan: this.content.normalizePanelSpan(value?.panelSpan),
      optional: value?.optional === true
    };
  }

  private normalizeAudit(value: Partial<HelpCenterAuditEntryDto> | null | undefined, kind: HelpCenterDocumentKind): HelpCenterAuditEntryDto | null {
    const id = `${value?.id ?? ''}`.trim();
    const action = value?.action;
    if (!id || (action !== 'seed' && action !== 'create' && action !== 'update' && action !== 'activate' && action !== 'delete')) {
      return null;
    }
    return {
      id,
      documentKind: this.normalizeKind(value?.documentKind ?? kind),
      lang: this.content.normalizeLang(value?.lang),
      languageLabel: this.languageLabel(value?.lang, value?.languageLabel),
      revisionId: `${value?.revisionId ?? ''}`.trim() || null,
      version: Number.isFinite(Number(value?.version)) ? Math.max(0, Math.trunc(Number(value?.version))) : null,
      action,
      actorUserId: `${value?.actorUserId ?? ''}`.trim(),
      createdAtIso: `${value?.createdAtIso ?? ''}`.trim(),
      message: `${value?.message ?? ''}`.trim()
    };
  }

  private normalizePrivacyConsent(value: Partial<PrivacyConsentDto> | null | undefined): PrivacyConsentDto | null {
    const userId = `${value?.userId ?? ''}`.trim();
    const revisionId = `${value?.revisionId ?? ''}`.trim();
    if (!userId || !revisionId) {
      return null;
    }
    const id = `${value?.id ?? `${userId}::${revisionId}`}`.trim();
    const revisionVersion = Math.max(1, Math.trunc(Number(value?.revisionVersion) || 1));
    const approvedOptionalSectionIds = Array.from(new Set(
      (Array.isArray(value?.approvedOptionalSectionIds) ? value.approvedOptionalSectionIds : [])
        .map(sectionId => `${sectionId ?? ''}`.trim())
        .filter(Boolean)
    )).sort(AppUtils.compareCodeUnits);
    return {
      id,
      userId,
      revisionId,
      revisionVersion,
      approvedOptionalSectionIds,
      acceptedAtIso: `${value?.acceptedAtIso ?? ''}`.trim(),
      updatedAtIso: `${value?.updatedAtIso ?? value?.acceptedAtIso ?? ''}`.trim(),
      source: value?.source === 'entry' ? 'entry' : 'settings'
    };
  }

  protected normalizeKind(kind: string | null | undefined): HelpCenterDocumentKind {
    if (kind === 'privacy' || kind === 'terms' || kind === 'explanation') {
      return kind;
    }
    return 'help';
  }

  protected normalizeContextKey(kind: HelpCenterDocumentKind, contextKey: string | null | undefined): string | null {
    if (kind !== 'explanation') {
      return null;
    }
    const normalized = `${contextKey ?? ''}`.trim();
    if (!normalized) {
      return null;
    }
    return this.surfaces.some(surface => surface.enabled && surface.key === normalized)
      ? normalized
      : null;
  }

  private requestLang(lang?: string | null): string {
    const explicit = this.content.normalizeRequestLanguage(lang);
    if (explicit) {
      return explicit;
    }
    return this.content.browserLanguage();
  }

  private languageLabel(lang: string | null | undefined, label: string | null | undefined): string {
    const explicit = `${label ?? ''}`.trim();
    if (explicit) {
      return explicit;
    }
    return this.content.languageLabel(lang);
  }

  private normalizeAvailableLanguages(value: readonly Partial<ContentLanguage>[] | null | undefined): ContentLanguage[] {
    const source = Array.isArray(value) && value.length > 0
      ? value
      : this.content.languages;
    const seen = new Set<string>();
    return source
      .map(item => {
        const lang = this.content.normalizeLang(item?.lang);
        return { lang, label: this.languageLabel(lang, item?.label) };
      })
      .filter(item => {
        if (seen.has(item.lang)) {
          return false;
        }
        seen.add(item.lang);
        return true;
      });
  }

  private normalizeHeaderColor(value: string | null | undefined): HelpCenterRevisionDto['headerColor'] {
    return AppUtils.enumValue(value, APP_STATIC_DATA.helpCenterHeaderColors, 'amber');
  }
}
