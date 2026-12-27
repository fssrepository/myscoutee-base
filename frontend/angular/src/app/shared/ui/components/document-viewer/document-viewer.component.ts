import { type HelpCenterDocumentKind } from '@common/app/shared/core/contracts/content/content.interface';
import { type HelpCenterRevisionDto } from '@common/app/shared/core/contracts/content/content.interface';
import { CommonModule } from '@angular/common';
import { Component, EventEmitter, computed, input, OnChanges, OnInit, Output, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { ActivatedRoute } from '@angular/router';

import { AppUtils } from '@common/app/shared/core/base/app-utils';
import { documentSectionLead } from '@common/app/shared/ui/converters/app/help-center-revision-document-viewer.converter';
import { DOCUMENT_VIEWER_HEADER_PALETTES } from '@common/app/shared/ui/components/document-viewer/document-viewer.types';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { resolveDeploymentPrivacyTokens } from '@common/app/shared/core/common/deployment-privacy-token.resolver';
import { FIREBASE_DEPLOYMENT } from '@common/app/shared/core/base/application-services';
import {
  LazyBgImageDirective,
  AccordionComponent,
  type UiAccordionItem,
  type UiAccordionModel,
  type UiAccordionSelectionToggleEvent,
  type UiAccordionToggleEvent,
  AppMenuComponent,
  type AppMenuItem,
  type AppMenuItemSelectEvent,
  type AppMenuPalette,
  IndicatorComponent,
  DeploymentBrandComponent,
  PopupComponent,
  type PopupModel
} from '@fssrepository/myscoutee-components';

import type {
  DocumentViewerAction,
  DocumentViewerActionEvent,
  DocumentViewerActionVisibility,
  DocumentViewerConfig,
  DocumentViewerHeaderPalette,
  DocumentViewerRouteData,
  DocumentViewerSection
} from '@common/app/shared/ui/components/document-viewer/document-viewer.types';

@Component({
  selector: 'app-document-viewer',
  standalone: true,
  imports: [
    CommonModule,
    MatIconModule,
    LazyBgImageDirective,
    AccordionComponent,
    DeploymentBrandComponent,
    IndicatorComponent,
    AppMenuComponent,
    PopupComponent
  ],
  templateUrl: './document-viewer.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './document-viewer.component.scss'
})
export class DocumentViewerComponent implements OnChanges, OnInit {
  private readonly deploymentConfiguration =
    inject(FIREBASE_DEPLOYMENT);
  protected readonly deploymentBranding =
    this.deploymentConfiguration.branding;
  private readonly i18n = inject(I18nService);
  private readonly route = inject(ActivatedRoute);
  private readonly helpCenter = inject(HelpCenterService);

  readonly config = input<DocumentViewerConfig | null>(null);

  @Output() readonly action = new EventEmitter<DocumentViewerActionEvent>();

  private readonly openSectionId = signal('');
  private readonly selectedSectionIds = signal(new Set<string>());
  private initialSelectedSectionIds = new Set<string>();
  private selectionInputSignature = '';
  private sectionSignature = '';
  private openSectionSignature = '';
  private readonly routeConfig = signal<DocumentViewerConfig | null>(null);
  protected readonly actionLayout = { actionSizing: 'content' } as const;

  ngOnInit(): void {
    if (!this.config()) {
      void this.prepareRouteDocument();
    }
  }

  ngOnChanges(): void {
    this.syncSelectionFromConfig();
    this.syncOpenSection();
  }

  protected readonly view = computed(() => {
    this.i18n.revision();
    const config = this.activeConfig();
    if (config?.open === false) return null;
    const isPopup = config?.shell === 'popup';
    const title = this.uiText(config?.title?.trim() || 'document.title');
    const description = config?.description?.trim();
    const subtitle = description ? this.uiText(description) : '';
    const versionLabel = config?.versionLabel?.trim() ?? '';
    const ariaLabel = this.uiText(config?.ariaLabel?.trim() || config?.title || 'document.title');
    const headerPalette = this.normalizeHeaderPalette(config?.headerPalette);
    const loading = config?.loading === true;
    const hasSections = Boolean(config?.sections?.length);
    const empty = !loading && !hasSections;
    const popup: PopupModel | null = isPopup ? {
      title, subtitle, headerBadge: versionLabel, ariaLabel, headerPalette,
      closeAriaLabel: this.uiText(config?.closeAriaLabel?.trim() || 'Close document'),
      translateTitle: false, translateSubtitle: false, translateHeaderBadge: false,
      closeOnBackdrop: config?.closeOnBackdrop !== false,
      size: 'wide', height: 'full', headerLayout: 'document', bodyLayout: 'flush',
      backdropTone: 'dim', onClose: event => this.requestClose(event)
    } : null;
    return {
      popup, title, description: subtitle, versionLabel, ariaLabel, loading, hasSections,
      headerPaletteClass: `document-viewer-header-${headerPalette}`,
      showBrand: !isPopup && config?.showBrand !== false,
      loadingLabel: loading ? this.uiText(config?.loadingLabel?.trim() || 'Loading document') : '',
      emptyIcon: config?.emptyState?.icon?.trim() || 'description',
      emptyTitle: empty ? this.uiText(config?.emptyState?.title?.trim() || 'Document is not available') : '',
      emptyDescription: empty ? this.uiText(config?.emptyState?.description?.trim() || 'Document content is not available right now.') : '',
      statusMessage: config?.statusMessage?.trim() ?? '',
      statusToneClass: config?.statusTone === 'error'
        ? 'document-viewer-status-message-error' : 'document-viewer-status-message-default'
    };
  });

  protected requestClose(sourceEvent?: Event): void {
    sourceEvent?.stopPropagation();
    this.activeConfig()?.onClose?.();
  }

  protected toggleSectionSelection(section: DocumentViewerSection, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    event?.stopImmediatePropagation();
    if (!section.toggleable) {
      return;
    }
    const next = new Set(this.selectedSectionIds());
    if (next.has(section.id)) {
      next.delete(section.id);
    } else {
      next.add(section.id);
    }
    this.selectedSectionIds.set(next);
  }

  protected readonly documentAccordionModel = computed<UiAccordionModel<string, DocumentViewerSection>>(() => {
    return {
      items: this.resolvedSections().map(section => ({
        id: section.id,
        title: section.title,
        icon: section.icon,
        palette: this.sectionAccordionPalette(section),
        open: this.openSectionId() === section.id,
        selectable: section.toggleable === true,
        selected: this.isSectionSelected(section),
        selectionAriaLabel: this.selectionAriaLabel(section),
        context: section
      })),
      labelSize: 'large'
    };
  });

  protected documentSectionFromItem(
    item: UiAccordionItem<string, DocumentViewerSection>
  ): DocumentViewerSection | null {
    return item.context
      ?? this.resolvedSections().find(section => section.id === item.id)
      ?? null;
  }

  protected onDocumentAccordionToggle(event: UiAccordionToggleEvent<string, DocumentViewerSection>): void {
    this.openSectionId.set(event.open ? event.id : '');
  }

  protected onDocumentAccordionSelectionToggle(event: UiAccordionSelectionToggleEvent<string, DocumentViewerSection>): void {
    const section = this.documentSectionFromItem(event.item);
    if (!section) {
      return;
    }
    this.toggleSectionSelection(section, event.sourceEvent);
  }

  protected isSectionSelected(section: DocumentViewerSection): boolean {
    return this.selectedSectionIds().has(section.id);
  }

  private sectionAccordionPalette(section: DocumentViewerSection): AppMenuPalette {
    if (section.tone === 'mandatory') {
      return 'amber';
    }
    if (section.tone === 'optional') {
      return 'blue';
    }
    return 'slate';
  }

  protected selectionAriaLabel(section: DocumentViewerSection): string {
    const title = section.title?.trim() || this.uiText('Section');
    return this.isSectionSelected(section)
      ? this.uiText(`${title} selected`)
      : this.uiText(`Select ${title}`);
  }

  private readonly visibleActions = computed(() => {
    return (this.activeConfig()?.actions ?? []).filter(action => this.isActionVisible(action.visible));
  });

  protected readonly actionMenuItems = computed<readonly AppMenuItem<string>[]>(() => {
    return this.visibleActions().map(action => ({
      id: action.id,
      label: action.label,
      icon: action.icon ?? undefined,
      kind: 'action',
      layout: 'action',
      palette: action.palette ?? 'blue',
      disabled: action.disabled === true,
      progress: action.progress ?? null,
      ariaLabel: action.label
    }));
  });

  protected onActionMenuSelect(event: AppMenuItemSelectEvent<string>): void {
    const action = this.visibleActions().find(item => item.id === event.id);
    if (!action || action.disabled) {
      return;
    }
    this.emitDocumentAction(action, event.sourceEvent);
  }

  protected uiText(value: string): string {
    return this.i18n.translateParams(
      value,
      { productName: this.deploymentBranding().productName }
    );
  }

  private syncSelectionFromConfig(): void {
    const config = this.activeConfig();
    const sections = config?.sections ?? [];
    const sectionSignature = sections
      .map(section => `${section.id}:${section.toggleable === true}:${section.selected === true}`)
      .join('|');
    const selectedIds = config?.selectedSectionIds
      ? config.selectedSectionIds.map(sectionId => `${sectionId ?? ''}`.trim()).filter(Boolean)
      : sections.filter(section => section.selected === true).map(section => section.id);
    const selectionInputSignature = selectedIds.join('|');
    if (sectionSignature === this.sectionSignature && selectionInputSignature === this.selectionInputSignature) {
      return;
    }
    this.sectionSignature = sectionSignature;
    this.selectionInputSignature = selectionInputSignature;
    this.selectedSectionIds.set(new Set(selectedIds));
    this.initialSelectedSectionIds = new Set(selectedIds);
  }

  private syncOpenSection(): void {
    const sections = this.activeConfig()?.sections ?? [];
    const nextSignature = sections.map(section => section.id).join('|');
    if (sections.length === 0) {
      this.openSectionSignature = '';
      this.openSectionId.set('');
      return;
    }
    const signatureChanged = nextSignature !== this.openSectionSignature;
    this.openSectionSignature = nextSignature;
    if (!signatureChanged) {
      if (this.openSectionId() && !sections.some(section => section.id === this.openSectionId())) {
        this.openSectionId.set(sections[0].id);
      }
      return;
    }
    if (!this.openSectionId() || !sections.some(section => section.id === this.openSectionId())) {
      this.openSectionId.set(sections[0].id);
    }
  }

  private currentSelectedSectionIds(): string[] {
    return Array.from(this.selectedSectionIds()).sort(AppUtils.compareCodeUnits);
  }

  private isSelectionDirty(): boolean {
    const current = this.currentSelectedSectionIds();
    const initial = Array.from(this.initialSelectedSectionIds).sort(AppUtils.compareCodeUnits);
    if (current.length !== initial.length) {
      return true;
    }
    return current.some((sectionId, index) => sectionId !== initial[index]);
  }

  private isActionVisible(visible: DocumentViewerActionVisibility | undefined): boolean {
    if (visible === 'dirty') {
      return this.isSelectionDirty();
    }
    return visible !== false;
  }

  private emitDocumentAction(action: DocumentViewerAction, sourceEvent?: Event): void {
    this.action.emit({
      id: action.id,
      action,
      selectedSectionIds: this.currentSelectedSectionIds(),
      sourceEvent: sourceEvent ?? new Event(action.id)
    });
  }

  private normalizeHeaderPalette(value: DocumentViewerHeaderPalette | null | undefined): DocumentViewerHeaderPalette {
    return AppUtils.enumValue(value, DOCUMENT_VIEWER_HEADER_PALETTES, 'amber');
  }

  private readonly activeConfig = computed(() => this.config() ?? this.routeConfig());

  private async prepareRouteDocument(): Promise<void> {
    const data = this.route.snapshot.data as DocumentViewerRouteData;
    const kind = this.normalizeDocumentKind(data.documentKind);
    this.routeConfig.set(this.createRouteConfig(data, null, true));
    try {
      await this.helpCenter.preload(kind);
      this.routeConfig.set(this.createRouteConfig(data, this.activeRevision(kind), false));
      this.syncSelectionFromConfig();
      this.syncOpenSection();
    } catch {
      this.routeConfig.set(this.createRouteConfig(data, null, false));
    }
  }

  private createRouteConfig(
    data: DocumentViewerRouteData,
    revision: HelpCenterRevisionDto | null,
    loading: boolean
  ): DocumentViewerConfig {
    const kind = this.normalizeDocumentKind(data.documentKind);
    return {
      shell: 'page',
      open: true,
      ariaLabel: data.ariaLabel?.trim() || this.defaultAriaLabel(kind),
      title: revision?.summary?.trim() || data.title?.trim() || this.defaultTitle(kind),
      description: revision?.description?.trim() || data.description?.trim() || this.defaultDescription(kind),
      versionLabel: this.routeVersionLabel(revision?.version),
      headerPalette: this.routeHeaderPalette(kind, revision?.headerColor ?? data.headerPalette),
      loading,
      loadingLabel: data.loadingLabel?.trim() || this.defaultLoadingLabel(kind),
      emptyState: {
        icon: data.emptyIcon?.trim() || this.defaultEmptyIcon(kind),
        title: data.emptyTitle?.trim() || this.defaultEmptyTitle(kind),
        description: data.emptyDescription?.trim() || this.defaultEmptyDescription(kind)
      },
      sections: (revision?.sections ?? []).map(section => ({
        id: section.id,
        icon: section.icon,
        title: section.title,
        blurb: section.blurb,
        contentHtml: section.contentHtml,
        points: section.points,
        details: section.details
      }))
    };
  }

  private readonly resolvedSections = computed<DocumentViewerSection[]>(() => {
    this.i18n.revision();
    const privacyContact = this.deploymentConfiguration.privacyContact();
    const text = {
      dataControllerLabel: this.i18n.translate(
        'deployment.privacy.data.controller'
      ),
      privacyContactEmailLabel: this.i18n.translate(
        'deployment.privacy.contact.email'
      ),
      contactNotPublished: this.i18n.translate(
        'deployment.privacy.contact.not.published'
      ),
      deletionEmailPrefix: this.i18n.translate(
        'deployment.privacy.deletion.email.prefix'
      ),
      deletionEmailSuffix: this.i18n.translate(
        'deployment.privacy.deletion.email.suffix'
      )
    };
    return (this.activeConfig()?.sections ?? []).map(section => ({
      ...section,
      blurb: documentSectionLead(section),
      contentHtml: resolveDeploymentPrivacyTokens(
        section.contentHtml,
        privacyContact,
        text
      )
    }));
  });

  private activeRevision(kind: HelpCenterDocumentKind): HelpCenterRevisionDto | null {
    if (kind === 'privacy') {
      return this.helpCenter.activePrivacyRevision();
    }
    if (kind === 'terms') {
      return this.helpCenter.activeTermsRevision();
    }
    return this.helpCenter.activeRevision();
  }

  private normalizeDocumentKind(value: string | null | undefined): HelpCenterDocumentKind {
    return value === 'privacy' || value === 'terms' ? value : 'help';
  }

  private routeVersionLabel(version: number | null | undefined): string {
    return Number.isFinite(Number(version)) && Number(version) > 0 ? `v${Math.trunc(Number(version))}` : '';
  }

  private routeHeaderPalette(
    kind: HelpCenterDocumentKind,
    value: DocumentViewerHeaderPalette | null | undefined
  ): DocumentViewerHeaderPalette {
    const normalized = this.normalizeHeaderPalette(value);
    return kind === 'help' && normalized === 'amber' ? 'teal' : normalized;
  }

  private defaultAriaLabel(kind: HelpCenterDocumentKind): string {
    if (kind === 'privacy') {
      return "privacy.consent.aria";
    }
    if (kind === 'terms') {
      return "terms.document.aria";
    }
    return "help";
  }

  private defaultTitle(kind: HelpCenterDocumentKind): string {
    if (kind === 'privacy') {
      return "privacy.document.title";
    }
    if (kind === 'terms') {
      return "terms.document.title";
    }
    return "help";
  }

  private defaultDescription(kind: HelpCenterDocumentKind): string {
    if (kind === 'terms') {
      return 'document.terms.description';
    }
    return '';
  }

  private defaultLoadingLabel(kind: HelpCenterDocumentKind): string {
    if (kind === 'privacy') {
      return "privacy.document.loading";
    }
    if (kind === 'terms') {
      return "terms.document.loading";
    }
    return "help.document.loading";
  }

  private defaultEmptyIcon(kind: HelpCenterDocumentKind): string {
    if (kind === 'privacy') {
      return 'policy';
    }
    if (kind === 'terms') {
      return 'rule';
    }
    return 'help_outline';
  }

  private defaultEmptyTitle(kind: HelpCenterDocumentKind): string {
    if (kind === 'privacy') {
      return "privacy.document.unavailable.title";
    }
    if (kind === 'terms') {
      return "terms.document.unavailable.title";
    }
    return "help.document.unavailable.title";
  }

  private defaultEmptyDescription(kind: HelpCenterDocumentKind): string {
    if (kind === 'privacy') {
      return "privacy.document.unavailable.description";
    }
    if (kind === 'terms') {
      return "terms.document.unavailable.description";
    }
    return "help.document.unavailable.description";
  }
}
