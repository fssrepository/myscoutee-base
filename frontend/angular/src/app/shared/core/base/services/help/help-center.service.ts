import type { HelpCenterDocumentKind } from '../../../contracts/content/content.interface';
import { ROUTE_ADAPTERS } from '../../application-services';
import type { AdapterInstance } from '../../adapter-loaders';
import {
  Injectable,
  computed,
  effect,
  untracked,
  inject,
  signal
} from '@angular/core';

import type { HelpCenterStateDto, PrivacyConsentDto, PrivacyConsentSaveRequestDto } from '../../../contracts';
import {
  BaseRouteModeService
} from '../platform/base-route-mode.service';
import { HelpCenterStore } from '../../../../ui/context/stores/app/help-center.store';
import { I18nService } from '../localization/i18n.service';

export const HELP_CENTER_LOAD_CONTEXT_KEY = 'help-center-load';

type HelpReader = Pick<AdapterInstance<'HttpHelpCenterService'>,
  'loadState' | 'loadPrivacyConsent' | 'savePrivacyConsent'>;

export abstract class HelpCenterDocuments<T extends HelpReader> extends BaseRouteModeService {
  protected abstract readonly adapters: { reference(key: 'LocalHelpCenterService' | 'HttpHelpCenterService'): T };
  protected readonly contentGroupId: () => string | null = () => null;
  protected readonly defaultGroup: string = 'template';
  private readonly helpCenterStore = inject(HelpCenterStore);
  private readonly i18n = inject(I18nService);
  private readonly helpStateRef = signal<HelpCenterStateDto | null>(null);
  private readonly privacyStateRef = signal<HelpCenterStateDto | null>(null);
  private readonly termsStateRef = signal<HelpCenterStateDto | null>(null);
  private readonly explanationStateRef = signal<HelpCenterStateDto | null>(null);
  private readonly stateGroups = new Map<HelpCenterDocumentKind, string | null>();
  private preloadPromises: Partial<Record<string, Promise<HelpCenterStateDto>>> = {};

  readonly state = this.helpStateRef.asReadonly();
  readonly privacyState = this.privacyStateRef.asReadonly();
  readonly termsState = this.termsStateRef.asReadonly();
  readonly explanationState = this.explanationStateRef.asReadonly();
  readonly activeRevision = computed(() => this.helpStateRef()?.activeRevision ?? null);
  readonly activePrivacyRevision = computed(() => this.privacyStateRef()?.activeRevision ?? null);
  readonly activeTermsRevision = computed(() => this.termsStateRef()?.activeRevision ?? null);
  readonly activeExplanationRevision = computed(() => this.explanationStateRef()?.activeRevision ?? null);
  readonly hasActiveRevision = computed(() => Boolean(this.activeRevision()));
  readonly hasActivePrivacyRevision = computed(() => Boolean(this.activePrivacyRevision()));
  readonly hasActiveTermsRevision = computed(() => Boolean(this.activeTermsRevision()));
  readonly hasActiveExplanationRevision = computed(() => Boolean(this.activeExplanationRevision()));
  readonly activeVersionLabel = computed(() => this.versionLabel(this.activeRevision()?.version));
  readonly activePrivacyVersionLabel = computed(() => this.versionLabel(this.activePrivacyRevision()?.version));
  readonly activeTermsVersionLabel = computed(() => this.versionLabel(this.activeTermsRevision()?.version));
  readonly activeExplanationVersionLabel = computed(() => this.versionLabel(this.activeExplanationRevision()?.version));

  protected watchContentGroup(): void {
    let current = this.contentGroupId();
    effect(() => {
      const next = this.contentGroupId();
      if (next === current) return;
      current = next;
      untracked(() => {
        if (this.stateGroups.get('help') !== next) this.helpStateRef.set(null);
        if (this.stateGroups.get('terms') !== next) this.termsStateRef.set(null);
        if (this.stateGroups.get('explanation') !== next) this.explanationStateRef.set(null);
      });
    });
  }

  async preload(kind: HelpCenterDocumentKind = 'help'): Promise<HelpCenterStateDto> {
    const documentKind = this.normalizeKind(kind);
    const key = `${documentKind === 'privacy' ? 'website' : this.contentGroupId() ?? this.defaultGroup}:${documentKind}`;
    if (!this.preloadPromises[key]) {
      this.preloadPromises[key] = this.loadState(documentKind).finally(() => {
        delete this.preloadPromises[key];
      });
    }
    return this.preloadPromises[key]!;
  }

  async preloadAll(): Promise<void> {
    await Promise.all([
      this.preload('help'),
      this.preload('privacy'),
      this.preload('terms')
    ]);
  }

  applyState(kind: HelpCenterDocumentKind, state: HelpCenterStateDto): void {
    this.setState(this.normalizeKind(kind), state);
  }

  async refresh(kind: HelpCenterDocumentKind = 'help', contextKey?: string | null): Promise<HelpCenterStateDto> {
    return this.loadState(this.normalizeKind(kind), undefined, contextKey);
  }

  async loadExplanationState(contextKey: string, lang?: string | null): Promise<HelpCenterStateDto> {
    return this.loadState('explanation', lang, contextKey);
  }

  async loadPrivacyConsent(
    userId: string,
    revisionId: string,
    revisionVersion?: number
  ): Promise<PrivacyConsentDto | null> {
    const consent = await this.adapterFor('/privacy/consents').loadPrivacyConsent(userId, revisionId, revisionVersion);
    return consent ? this.clonePrivacyConsent(consent) : null;
  }

  async savePrivacyConsent(request: PrivacyConsentSaveRequestDto): Promise<PrivacyConsentDto> {
    return this.clonePrivacyConsent(await this.adapterFor('/privacy/consents').savePrivacyConsent(request));
  }

  private async loadState(kind: HelpCenterDocumentKind, lang?: string | null, contextKey?: string | null): Promise<HelpCenterStateDto> {
    const groupId = kind === 'privacy' ? null : this.contentGroupId();
    const state = await this.helpService(kind).loadState(kind, lang ?? this.i18n.currentLanguage(), contextKey, groupId);
    if (kind === 'privacy' || groupId === this.contentGroupId()) this.setState(kind, state);
    return this.cloneState(state);
  }

  protected helpService(kind: HelpCenterDocumentKind): T {
    return this.adapterFor(`/${kind}/active`);
  }

  private adapterFor(route: string): T {
    return this.resolveRouteService(route,
      this.adapters.reference('LocalHelpCenterService'), this.adapters.reference('HttpHelpCenterService'));
  }

  protected setState(kind: HelpCenterDocumentKind, state: HelpCenterStateDto): void {
    this.stateGroups.set(kind, kind === 'privacy' ? null : this.contentGroupId());
    const cloned = this.cloneState(state);
    if (kind === 'privacy') {
      this.privacyStateRef.set(cloned);
      this.helpCenterStore.setPrivacyState(cloned);
      return;
    }
    if (kind === 'terms') {
      this.termsStateRef.set(cloned);
      return;
    }
    if (kind === 'explanation') {
      this.explanationStateRef.set(cloned);
      return;
    }
    this.helpStateRef.set(cloned);
  }

  protected normalizeKind(kind: string | null | undefined): HelpCenterDocumentKind {
    if (kind === 'privacy' || kind === 'terms' || kind === 'explanation') {
      return kind;
    }
    return 'help';
  }

  private versionLabel(version: number | null | undefined): string {
    return Number.isFinite(Number(version)) && Number(version) > 0 ? `v${Math.trunc(Number(version))}` : '';
  }

  protected cloneState(state: HelpCenterStateDto): HelpCenterStateDto {
    return {
      activeRevision: state.activeRevision
        ? {
            ...state.activeRevision,
            sections: state.activeRevision.sections.map(section => ({
              ...section,
              imageUrls: [...(section.imageUrls ?? [])]
            }))
          }
        : null,
      revisions: state.revisions.map(revision => ({
        ...revision,
        sections: revision.sections.map(section => ({
          ...section,
          imageUrls: [...(section.imageUrls ?? [])]
        }))
      })),
      auditTrail: state.auditTrail.map(entry => ({ ...entry })),
      availableLanguages: state.availableLanguages.map(language => ({ ...language })),
      guideFields: state.guideFields.map(field => ({ ...field }))
    };
  }

  private clonePrivacyConsent(consent: PrivacyConsentDto): PrivacyConsentDto {
    return {
      ...consent,
      approvedOptionalSectionIds: [...consent.approvedOptionalSectionIds]
    };
  }
}

@Injectable({ providedIn: 'root' })
export class HelpCenterService extends HelpCenterDocuments<HelpReader> {
  protected readonly adapters = inject(ROUTE_ADAPTERS);
}
