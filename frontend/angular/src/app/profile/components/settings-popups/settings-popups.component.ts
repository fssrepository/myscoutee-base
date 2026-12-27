
import {
  signal,
  computed,
  Component,
  HostListener,
  effect,
  inject,
  input,
  output,
  ChangeDetectionStrategy
} from '@angular/core';

import {
  AppUtils
} from '@common/app/shared/core/base/app-utils';
import {
  APP_STATIC_DATA
} from '@common/app/shared/core/common/app-static-data';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';

import { DocumentViewerComponent } from '../../../shared/ui/components/document-viewer/document-viewer.component';
import { type DocumentViewerAction, type DocumentViewerActionEvent, type DocumentViewerActionVisibility, type DocumentViewerConfig } from '../../../shared/ui/components/document-viewer';

import { HelpCenterRevisionDocumentViewerConfigConverter } from '@common/app/shared/ui/converters/app/help-center-revision-document-viewer.converter';
import {
  ProfileStore
} from '@common/app/shared/ui/context/stores/profile/profile.store';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';

@Component({
  selector: 'app-profile-settings-popups',
  standalone: true,
  imports: [
    DocumentViewerComponent
  ],
  templateUrl: './settings-popups.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './settings-popups.component.scss'
})
export class ProfileSettingsPopupsComponent {
  private readonly profileStore = inject(ProfileStore);
  private readonly helpCenter = inject(HelpCenterService);
  private readonly privacyPolicy = inject(PrivacyPolicyService);
  private readonly userProfileStore = inject(ACTIVE_PROFILE);
  readonly accountId = input<string>();
  readonly privacySaved = output<boolean>();
  protected readonly activePopup = this.profileStore.settingsPopup;
  protected readonly activeUserId = computed(() => this.accountId() ?? this.userProfileStore.activeUserId());
  protected readonly privacyConsentRequired = this.profileStore.privacyConsentRequired;
  private readonly settingsPrivacySaving = signal(false);
  private readonly settingsPrivacySaveMessage = signal('');
  private readonly settingsPrivacySaveError = signal('');
  private readonly settingsPrivacyConsentLoadPending = signal(false);
  private readonly settingsPrivacyActiveRevisionConsentSaved = signal(false);
  private settingsPrivacyConsentLoadedForKey = '';
  private settingsPrivacyConsentLoadToken = 0;
  private readonly settingsApprovedPrivacySectionIds = signal(new Set<string>());

  constructor() {
    effect(() => {
      if (this.activePopup() !== 'privacy') {
        return;
      }
      this.syncSettingsPrivacyConsentForRevision();
    });
  }

  @HostListener('window:keydown.escape', ['$event'])
  protected onWindowEscape(event: Event): void {
    if (!this.activePopup()) {
      return;
    }
    (event as KeyboardEvent).stopPropagation();
    this.closePopup();
  }

  protected closePopup(): void {
    this.profileStore.closeSettingsPopup({
      keepPrivacyOpen: this.privacyConsentRequired()
    });
  }

  protected completePrivacyPopup(): void {
    this.profileStore.clearPrivacyConsentRequirement();
    this.profileStore.closeSettingsPopup();
  }

  protected readonly privacyDocumentConfig = computed<DocumentViewerConfig>(() => {
    const revision = this.helpCenter.activePrivacyRevision();
    return HelpCenterRevisionDocumentViewerConfigConverter.convert({
      revision,
      open: this.activePopup() === 'privacy',
      shell: 'popup',
      onClose: () => this.closePopup(),
      ariaLabel: "privacy.consent.aria",
      closeAriaLabel: "privacy.popup.close",
      closeOnBackdrop: !this.privacyConsentRequired(),
      titleFallback: "privacy.document.title",
      versionLabel: this.helpCenter.activePrivacyVersionLabel(),
      loading: !revision,
      loadingLabel: "privacy.document.loading",
      emptyState: {
        icon: 'policy',
        title: "privacy.document.unavailable.title",
        description: "privacy.document.unavailable.description"
      },
      sectionMode: 'privacy',
      selectedSectionIds: this.settingsApprovedPrivacySectionIds(),
      actions: this.privacyDocumentActions(),
      statusMessage: this.settingsPrivacySaveError() || this.settingsPrivacySaveMessage(),
      statusTone: this.settingsPrivacySaveError() ? 'error' : 'default'
    });
  });

  protected readonly termsDocumentConfig = computed<DocumentViewerConfig>(() => {
    const revision = this.helpCenter.activeTermsRevision();
    return HelpCenterRevisionDocumentViewerConfigConverter.convert({
      revision,
      open: this.activePopup() === 'terms',
      shell: 'popup',
      onClose: () => this.closePopup(),
      ariaLabel: "terms.document.aria",
      closeAriaLabel: "terms.popup.close",
      titleFallback: "terms.document.title",
      descriptionFallback: 'document.terms.description',
      versionLabel: this.helpCenter.activeTermsVersionLabel(),
      loading: !revision,
      loadingLabel: "terms.document.loading",
      emptyState: {
        icon: 'rule',
        title: "terms.document.unavailable.title",
        description: "terms.document.unavailable.description"
      }
    });
  });

  protected readonly helpDocumentConfig = computed<DocumentViewerConfig>(() => {
    const revision = this.helpCenter.activeRevision();
    const headerPalette = AppUtils.enumValue(
      revision?.headerColor,
      APP_STATIC_DATA.documentViewerHeaderPalettes,
      'teal'
    );
    return HelpCenterRevisionDocumentViewerConfigConverter.convert({
      revision,
      open: this.activePopup() === 'help',
      shell: 'popup',
      onClose: () => this.closePopup(),
      ariaLabel: "help",
      closeAriaLabel: "help.popup.close.aria",
      titleFallback: "help",
      versionLabel: this.helpCenter.activeVersionLabel(),
      headerPalette: headerPalette === 'amber' ? 'teal' : headerPalette,
      loading: !revision,
      loadingLabel: "help.document.loading",
      emptyState: {
        icon: 'help_outline',
        title: "help.document.unavailable.title",
        description: "help.document.unavailable.description"
      },
    });
  });

  protected onPrivacyDocumentAction(event: DocumentViewerActionEvent): void {
    if (event.id === 'settings-privacy-save') {
      void this.saveSettingsPrivacyChoices(event.selectedSectionIds);
    }
  }

  private privacyDocumentActions(): readonly DocumentViewerAction[] {
    return [{
      id: 'settings-privacy-save',
      label: this.settingsPrivacySaveButtonLabel(),
      icon: 'check_circle',
      palette: 'blue',
      disabled: !this.canRunSettingsPrivacySaveAction(),
      visible: this.settingsPrivacySaveActionVisibility(),
      progress: this.settingsPrivacySaving()
        ? {
            state: 'loading',
            shape: 'button'
          }
        : null
    }];
  }

  private settingsPrivacySaveActionVisibility(): DocumentViewerActionVisibility {
    const revision = this.helpCenter.activePrivacyRevision();
    if (!revision) {
      return false;
    }
    if (this.privacyConsentRequired()) {
      return true;
    }
    if (!this.settingsPrivacyConsentLoadPending() && !this.settingsPrivacyActiveRevisionConsentSaved()) {
      return true;
    }
    return this.privacyPolicy.hasOptionalPrivacySections(revision) ? 'dirty' : false;
  }

  private canRunSettingsPrivacySaveAction(): boolean {
    return !this.settingsPrivacySaving() && !this.settingsPrivacyConsentLoadPending();
  }

  private settingsPrivacySaveButtonLabel(): string {
    if (this.settingsPrivacySaving()) {
      return "saving";
    }
    return this.privacyConsentRequired() || !this.settingsPrivacyActiveRevisionConsentSaved()
      ? "privacy.preferences.approve"
      : "privacy.preferences.save";
  }

  private async saveSettingsPrivacyChoices(selectedSectionIds: readonly string[]): Promise<void> {
    const revision = this.helpCenter.activePrivacyRevision();
    const userId = this.activeUserId().trim();
    if (!revision || !userId || !this.canRunSettingsPrivacySaveAction()) {
      return;
    }
    this.settingsPrivacySaving.set(true);
    this.settingsPrivacySaveMessage.set('');
    this.settingsPrivacySaveError.set('');
    try {
      const optionalSectionIds = this.privacyPolicy.optionalPrivacySectionIds(revision.sections);
      const approvedOptionalSectionIds = Array.from(new Set(selectedSectionIds))
        .filter(sectionId => optionalSectionIds.has(sectionId))
        .sort(AppUtils.compareCodeUnits);
      const consent = await this.privacyPolicy.saveConsent({
        userId,
        revisionId: revision.id,
        revisionVersion: revision.version,
        approvedOptionalSectionIds,
        source: 'settings'
      });
      this.settingsPrivacyActiveRevisionConsentSaved.set(this.privacyPolicy.isPrivacyConsentCurrent(consent, revision));
      this.privacySaved.emit(this.settingsPrivacyActiveRevisionConsentSaved());
      this.settingsApprovedPrivacySectionIds.set(new Set(consent.approvedOptionalSectionIds));
      this.settingsPrivacySaveMessage.set("privacy.preferences.save.success");
      this.completePrivacyPopup();
    } catch {
      this.settingsPrivacySaveError.set('Privacy choices could not be saved.');
    } finally {
      this.settingsPrivacySaving.set(false);
    }
  }

  private syncSettingsPrivacyConsentForRevision(): void {
    const revision = this.helpCenter.activePrivacyRevision();
    const userId = this.activeUserId().trim();
    const optionalSectionIds = this.privacyPolicy.optionalPrivacySectionIds(revision?.sections ?? []);
    const revisionKey = revision && userId ? `${userId}::${this.privacyPolicy.revisionKey(revision)}` : '';
    if (!revision || !revisionKey) {
      this.settingsPrivacyConsentLoadedForKey = '';
      this.settingsPrivacyConsentLoadPending.set(false);
      this.settingsPrivacyActiveRevisionConsentSaved.set(false);
      this.settingsApprovedPrivacySectionIds.update(ids => this.privacyPolicy.filteredSectionIds(ids, optionalSectionIds));
      return;
    }
    if (this.settingsPrivacyConsentLoadedForKey === revisionKey) {
      return;
    }
    this.settingsPrivacyConsentLoadedForKey = revisionKey;
    const loadToken = ++this.settingsPrivacyConsentLoadToken;
    this.settingsPrivacyConsentLoadPending.set(true);
    this.settingsPrivacyActiveRevisionConsentSaved.set(false);
    this.settingsPrivacySaveError.set('');
    void this.privacyPolicy.loadConsent(userId, revision.id, revision.version)
      .then(consent => {
        if (loadToken !== this.settingsPrivacyConsentLoadToken || this.settingsPrivacyConsentLoadedForKey !== revisionKey) {
          return;
        }
        this.settingsPrivacyConsentLoadPending.set(false);
        this.settingsPrivacyActiveRevisionConsentSaved.set(this.privacyPolicy.isPrivacyConsentCurrent(consent, revision));
        this.settingsApprovedPrivacySectionIds.set(new Set(
          (consent?.approvedOptionalSectionIds ?? []).filter(sectionId => optionalSectionIds.has(sectionId))
        ));
      })
      .catch(() => {
        if (loadToken !== this.settingsPrivacyConsentLoadToken || this.settingsPrivacyConsentLoadedForKey !== revisionKey) {
          return;
        }
        this.settingsPrivacyConsentLoadPending.set(false);
        this.settingsPrivacyActiveRevisionConsentSaved.set(false);
        this.settingsApprovedPrivacySectionIds.set(new Set());
        this.settingsPrivacySaveError.set('Privacy choices could not be loaded.');
      });
  }
}
