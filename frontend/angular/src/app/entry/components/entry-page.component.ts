import { GUIDE_CONTEXT } from '@fssrepository/myscoutee-components';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { preloadAdapterMode } from '@common/app/shared/core/base/adapter-loaders';
import { frontendUnavailable } from '@common/app/shared/core/common/backend-connectivity';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { NgComponentOutlet } from '@angular/common';
import type { UserDto } from '@common/app/shared/core/contracts/accounts/user.interface';
import { Component, DestroyRef, ErrorHandler, Injector, OnInit, ViewContainerRef, computed, effect, inject, inputBinding, outputBinding, signal, untracked, viewChild, type Type, ChangeDetectionStrategy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { DeploymentBrandComponent, IndicatorComponent, PopupComponent, I18nPipe, DialogStore, AppMenuComponent, type AppMenuItem } from '@fssrepository/myscoutee-components';
import { MatIconModule } from '@angular/material/icon';
import { MatRippleModule } from '@angular/material/core';
import { ExplanationLauncherComponent } from '../../shared/ui/components/explanation-popup/explanation-launcher.component';
import { LandingGuideSurfaceDirective } from './entry-landing/landing-guide-surface.directive';
import { LANDING_EXPLANATION_GUIDE } from '@common/app/shared/core/base/services/help/landing-explanation-guide';
import type { EntryFirebaseAuthPopupComponent } from './entry-firebase-auth-popup/entry-firebase-auth-popup.component';
import type { DocumentViewerComponent } from '../../shared/ui/components/document-viewer';
import { POPUP_ADAPTERS, POPUP_ADAPTER } from '../../shared/ui/context/popup-adapter-loaders';
import { HelpCenterRevisionDocumentViewerConfigConverter } from '@common/app/shared/ui/converters/app/help-center-revision-document-viewer.converter';
import type { DocumentViewerActionEvent, DocumentViewerConfig } from '../../shared/ui/components/document-viewer';
import type { FirebaseAuthRequestDto, EntryConsentStateDto, EntryConsentAuditRecordDto } from '@common/app/shared/core/contracts/accounts/user.interface';
import { SessionService, type AppSession } from '@common/app/shared/core/base/services/accounts/session.service';
import { FirebaseAppService } from '@common/app/shared/core/base/services/accounts/firebase-app.service';
import type { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { EntryConsentComponent } from './entry-consent.component';
import { automaticPrivacyConsentEnabled, PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { PwaService } from '@common/app/shared/core/base/services/platform/pwa.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { APP_STORAGE_KEYS } from '@common/app/shared/core/common/storage-scope';
import { environment } from '@common/environments/environment';
import { DemoBootstrapSelectorStore, checkDemoLocation, navigateDemoMember } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';

@Component({
  selector: 'app-entry-page', standalone: true,
  imports: [EntryConsentComponent, DeploymentBrandComponent, AppMenuComponent, MatIconModule, MatRippleModule, NgComponentOutlet, IndicatorComponent, PopupComponent, I18nPipe, ExplanationLauncherComponent, LandingGuideSurfaceDirective],
  providers: [{ provide: GUIDE_CONTEXT, useExisting: ExplanationGuideService }, { provide: ExplanationGuideService, useExisting: LANDING_EXPLANATION_GUIDE }],
  templateUrl: './entry-page.component.html', changeDetection: ChangeDetectionStrategy.Eager,
 styleUrl: './entry-page.component.scss'
})
export class EntryPageComponent implements OnInit {
  private readonly popupAdapters = inject(POPUP_ADAPTERS);
  private readonly popupErrors = inject(ErrorHandler);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly privacyDocumentHost = viewChild('privacyDocumentHost', { read: ViewContainerRef });
  private readonly authPopupHost = viewChild('authPopupHost', { read: ViewContainerRef });
  protected readonly documentViewerComponent = signal<Type<DocumentViewerComponent> | null>(null);
  protected readonly authPopupComponent = signal<Type<EntryFirebaseAuthPopupComponent> | null>(null);
  protected readonly profileEditorHostComponent = signal<Type<unknown> | null>(null);
  protected readonly deployment = inject(DeploymentConfigurationService);
  protected readonly pwa = inject(PwaService);
  protected readonly session = inject(SessionService);
  protected readonly privacy = inject(PrivacyPolicyService);
  protected readonly authOpen = signal(false);
  protected readonly consentBanner = signal<'missing' | 'updated' | null>(null);
  protected readonly consentOpen = signal(false);
  protected readonly busy = signal(false);
  protected readonly entryDisabled = computed(() => this.busy() || !!this.consentBanner());
  protected readonly error = signal('');
  protected readonly localMode = environment.activitiesDataSource === 'local';
  protected readonly exploreItems = computed<readonly AppMenuItem[]>(() => [{
    id: 'explore', label: 'explore', icon: 'rocket_launch', kind: 'action',
    layout: 'action', palette: 'brand', disabled: this.entryDisabled() || this.frontendOffline()
  }]);
  private readonly runtime = inject(AppRuntimeStore);
  protected readonly frontendOffline = computed(() => !this.runtime.isOnline() || frontendUnavailable());
  private readonly profiles = inject(UserProfileStore);
  private readonly dialogs = inject(DialogStore);
  private readonly firebase = inject(FirebaseAppService);
  private users: UsersService | undefined;
  private readonly selector = inject(DemoBootstrapSelectorStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly i18n = inject(I18nService);
  private readonly landingGuide = inject(LANDING_EXPLANATION_GUIDE);
  private pendingEntry: 'explore' | 'login' | 'operator' | null = null;
  private preparation: Promise<void> | null = null;
  private readonly privacyLoading = signal(false);

  protected readonly privacyConfig = computed<DocumentViewerConfig>(() => {
    this.i18n.revision();
    return HelpCenterRevisionDocumentViewerConfigConverter.convert({
      revision: this.privacy.activeRevision(), open: this.consentOpen(), shell: 'popup',
      onClose: () => this.closeConsent(), closeOnBackdrop: false,
      titleFallback: this.i18n.translate('privacy.document.title'), ariaLabel: this.i18n.translate('privacy.consent.aria'),
      loading: this.privacyLoading(), loadingLabel: this.i18n.translate('privacy.document.loading'),
      sectionMode: 'privacy', versionLabel: this.privacy.activeVersionLabel(),
      selectedSectionIds: this.privacy.activeRevision() ? this.privacy.loadEntryOptionalApprovals(this.privacy.activeRevision()!) : [],
      actions: [
        { id: 'entry-privacy-reject', label: this.i18n.translate('cancel'), palette: 'slate', disabled: this.busy() },
        { id: 'entry-privacy-accept', label: this.i18n.translate('privacy.consent.accept'),
          icon: this.busy() ? 'hourglass_top' : null, palette: 'blue',
          disabled: this.busy() || !this.privacy.activeRevision(),
          progress: this.busy() ? { state: 'loading', shape: 'button' } : null }
      ],
      statusMessage: this.error(), statusTone: this.error() ? 'error' : 'default'
    });
  });

  constructor() {
    effect(onCleanup => {
      const host = this.privacyDocumentHost();
      const component = this.documentViewerComponent();
      if (!host) return;
      if (!component) {
        void this.popupAdapters.load(POPUP_ADAPTER.DOCUMENT_VIEWER).then(module => {
          if (!this.destroyRef.destroyed) this.documentViewerComponent.set(module.DocumentViewerComponent);
        }).catch(error => {
          this.consentOpen.set(false);
          this.popupErrors.handleError(error);
        });
        return;
      }
      const ref = untracked(() => host.createComponent(component, { bindings: [
        inputBinding('config', () => this.privacyConfig()),
        outputBinding<DocumentViewerActionEvent>('action', event => { void this.consentAction(event.id, event.selectedSectionIds); })
      ] }));
      onCleanup(() => ref.destroy());
    });
    effect(() => {
      if (!this.authOpen() || this.authPopupComponent()) return;
      void this.popupAdapters.load(POPUP_ADAPTER.ENTRY_AUTH).then(module => {
        if (!this.destroyRef.destroyed) this.authPopupComponent.set(module.EntryFirebaseAuthPopupComponent);
      }).catch(error => this.popupErrors.handleError(error));
    });
    effect(onCleanup => {
      const host = this.authPopupHost();
      const component = this.authPopupComponent();
      if (!host || !component) return;
      const ref = untracked(() => host.createComponent(component, { bindings: [
        inputBinding('open', () => this.authOpen()),
        inputBinding('busy', () => this.session.authBusy()),
        inputBinding('statusMessage', () => this.session.authNotice() || this.error()),
        outputBinding<void>('closeRequested', () => this.authOpen.set(false)),
        outputBinding<FirebaseAuthRequestDto>('authRequested', event => { void this.authenticate(event); })
      ] }));
      onCleanup(() => ref.destroy());
    });
  }

  ngOnInit(): void {
    this.landingGuide.beginVisit();
    if (environment.firebaseLoginEnabled) void this.firebase.ensureFirebaseRuntime();
    const content = this.prepareContent();
    if (this.session.currentSession() && !this.localMode) {
      this.busy.set(true);
      void content.then(() => this.finishEntry())
        .catch(() => this.error.set('entry.user.open.error'))
        .finally(() => this.busy.set(false));
    } else {
      void content.then(() => {
        if (!automaticPrivacyConsentEnabled() || !this.privacy.activeRevision()?.sections.length) return;
        const state = this.consentState();
        if (state === 'current') return;
        const last = this.consentAudit().at(-1);
        if (last?.action === 'rejected') {
          if (last.version === this.consentVersion()) return;
          this.consentBanner.set('updated');
        } else this.consentBanner.set(state);
      }).catch(() => this.error.set('Privacy content is not available right now.'));
    }
  }

  protected async requestEntry(mode: 'explore' | 'login' | 'operator'): Promise<void> {
    if (this.busy()) return;
    this.error.set('');
    this.pendingEntry = mode;
    this.busy.set(true);
    try {
      await this.prepareContent();
      if (!this.privacy.activeRevision()) throw new Error('Privacy content is not available right now.');
      if (this.consentState() === 'current') {
        this.consentOpen.set(false);
        await this.continueEntry();
      } else {
        this.consentOpen.set(true);
      }
    } catch { this.error.set('Privacy content is not available right now.'); }
    finally { this.busy.set(false); }
  }

  protected closeConsent(): void {
    if (this.busy()) return;
    this.pendingEntry = null;
    this.consentOpen.set(false);
  }

  protected async consentAction(id: string, selected?: readonly string[]): Promise<void> {
    if (this.busy()) return;
    const revision = this.privacy.activeRevision();
    if (!revision) return;
    const accepted = id === 'entry-privacy-accept';
    if (!accepted && id !== 'entry-privacy-reject') return;
    this.busy.set(true);
    try {
      const now = new Date().toISOString();
      const version = this.consentVersion();
      if (accepted) {
        this.privacy.saveEntryOptionalApprovals(revision, selected ?? Array.from(this.privacy.optionalPrivacySectionIds(revision.sections)));
        localStorage.setItem(APP_STORAGE_KEYS.entryConsent, JSON.stringify({ version, accepted: true, acceptedAtIso: now } satisfies EntryConsentStateDto));
      } else {
        if (!selected) this.privacy.saveEntryOptionalApprovals(revision, []);
        localStorage.removeItem(APP_STORAGE_KEYS.entryConsent);
      }
      this.appendConsentAudit({ tsIso: now, action: accepted ? 'accepted' : 'rejected', version, source: 'entry', userAgent: navigator.userAgent });
      this.consentOpen.set(false);
      this.consentBanner.set(null);
      this.error.set('');
      if (accepted && this.pendingEntry) await this.continueEntry();
      else this.pendingEntry = null;
    } catch { this.error.set('Privacy choices could not be saved.'); }
    finally { this.busy.set(false); }
  }

  protected async authenticate(request: FirebaseAuthRequestDto): Promise<void> {
    const session = await this.session.startAuthSession(request);
    if (!session) return;
    try { this.authOpen.set(false); await this.finishEntry(); }
    catch { this.error.set('entry.user.open.error'); }
  }

  private async prepareContent(): Promise<void> {
    if (!this.preparation) {
      this.privacyLoading.set(true);
      // DemoBootstrapSelectorComponent owns demo preparation after its first paint.
      this.preparation = this.privacy.prepareOpen().then(() => undefined)
        .finally(() => { this.preparation = null; this.privacyLoading.set(false); });
    }
    return this.preparation;
  }

  private consentVersion(): string {
    return `privacy:${this.privacy.revisionKey(this.privacy.activeRevision()!)}`;
  }

  private consentState(): 'current' | 'updated' | 'missing' {
    try {
      const value = JSON.parse(localStorage.getItem(APP_STORAGE_KEYS.entryConsent) ?? 'null') as EntryConsentStateDto | null;
      if (value?.accepted !== true || !value.acceptedAtIso?.trim()) return 'missing';
      return value.version === this.consentVersion() ? 'current' : 'updated';
    } catch { return 'missing'; }
  }

  private consentAudit(): EntryConsentAuditRecordDto[] {
    try {
      const entries: unknown = JSON.parse(localStorage.getItem(APP_STORAGE_KEYS.entryConsentAudit) ?? '[]');
      return Array.isArray(entries) ? entries : [];
    } catch { return []; }
  }

  private appendConsentAudit(entry: EntryConsentAuditRecordDto): void {
    localStorage.setItem(APP_STORAGE_KEYS.entryConsentAudit, JSON.stringify([...this.consentAudit(), entry].slice(-100)));
  }

  private async continueEntry(): Promise<void> {
    const mode = this.pendingEntry;
    this.pendingEntry = null;
    if (mode === 'login' || mode === 'operator') {
      await Promise.all([
        preloadAdapterMode(environment.activitiesDataSource),
        environment.firebaseLoginEnabled ? this.firebase.ensureFirebaseRuntime()
          : Promise.resolve(this.session.setFirebaseRuntimeAvailable(false))
      ]);
      // Match native openEntryOperator: installed operators can sign in before Firebase is configured.
      if (this.session.authMode === 'firebase' || (mode === 'operator' && !this.localMode)) {
        this.authOpen.set(true); return;
      }
    }
    this.selector.openDemoBootstrapSelector({
      mode: mode === 'operator' ? 'operator' : 'member',
      selectableModes: mode === 'operator' ? ['operator'] : ['member', 'admin', 'operator'],
      onSelect: async (userId) => {
        const previous = this.session.currentSession();
        let selected: AppSession | null = null;
        try {
          selected = this.localMode ? this.session.startDemoSession(userId) : await this.session.startTrackedDemoSession(userId);
          if (!selected) return this.i18n.translate(this.session.authNotice() || 'demo.session.open.error');
          if (selected !== this.session.currentSession()) return false;
          if (await this.finishEntry(true)) return true;
        } catch { this.error.set('entry.user.open.error'); }
        // A retry can reuse a tracked session. Roll back only a new login still owned by this selection.
        if (selected && selected === this.session.currentSession() && (!previous || previous.sessionId !== selected.sessionId)) {
          this.profiles.setActiveUserId('');
          await this.session.cancelDemoEntry(selected);
        }
        return false;
      }
    });
  }

  private async loadUsersService(): Promise<UsersService> {
    if (this.users) return this.users;
    const { UsersService } = await import('@common/app/shared/core/base/services/accounts/users.service');
    return this.users ??= this.injector.get(UsersService);
  }

  private async finishEntry(fromSelector = false): Promise<boolean> {
    const session = this.session.currentSession();
    if (!session) return false;
    const users = await this.loadUsersService();
    const cachedUser = this.localMode && session.kind === 'demo'
      ? users.peekCachedUserById(session.userId) : null;
    const localWorkspaceUser = cachedUser
      && ['/home', '/admin', '/operator'].includes(this.workspaceDestination(cachedUser).split(/[?#]/, 1)[0]);
    // Use the prepared local profile for entry gates. Every workspace loads
    // the profile through the same avatar indicator after navigation.
    let user = localWorkspaceUser ? cachedUser : await users.loadUserById(session.kind === 'demo' ? session.userId : undefined);
    if (!user) throw new Error('User not found.');
    // Account consent belongs to the destination in the native entry flow.
    // MCP authorization has no member shell, so it retains its entry check.
    if (this.workspaceDestination(user).split(/[?#]/, 1)[0] === '/mcp/authorize') {
      const revision = this.privacy.activeRevision();
      if (!revision) throw new Error('Consent required.');
      // Saved account choices take precedence over browser entry choices.
      const consent = await this.privacy.loadConsent(user.id, revision.id, revision.version);
      const current = consent?.revisionId === revision.id && consent.revisionVersion >= revision.version;
      if (!current && !await this.privacy.syncAnonymousEntryConsent(user.id, revision)) throw new Error('Consent required.');
    }
    if (user.profileStatus === 'deleted') {
      user = await this.reactivate(user);
      if (!user) return false;
    }
    if (user.profileStatus === 'blocked' || user.profileStatus === 'inactive') {
      await this.cancelEntry();
      this.error.set('This account is not active.');
      return false;
    }
    if (!user.admin && !user.operator) {
      const eligibility = await checkDemoLocation(users, user.locationCoordinates);
      if (eligibility && !eligibility.eligible) {
        await this.cancelEntry();
        throw new Error(eligibility.message || 'Unavailable in your country');
      }
    }
    if (user.profileStatus === 'onboarding') {
      const [{ ProfileEditorStore }, module] = await Promise.all([
        import('../../shared/ui/context/stores/profile/profile-editor.store'),
        this.popupAdapters.load(POPUP_ADAPTER.PROFILE_EDITOR_HOST)
      ]);
      if (this.destroyRef.destroyed) return false;
      this.profiles.setActiveUserProfile(user);
      this.profileEditorHostComponent.set(module.ProfileEditorHostComponent);
      this.injector.get(ProfileEditorStore).begin({ onSaved: saved => this.enterWorkspace(saved).then(() => undefined), onCancel: () => this.cancelEntry() });
      return true;
    }
    if (fromSelector && !user.admin && !user.operator) {
      return navigateDemoMember(this.router, this.workspaceDestination(user), this.localMode);
    }
    return this.enterWorkspace(user);
  }

  private enterWorkspace(user: UserDto): Promise<boolean> {
    return this.router.navigateByUrl(this.workspaceDestination(user));
  }

  private workspaceDestination(user: UserDto): string {
    const redirect = this.route.snapshot.queryParamMap.get('redirect');
    // Keep the native post-login redirect, limited to retained routes.
    const path = redirect?.split(/[?#]/, 1)[0];
    return path && ['/home', '/admin', '/operator', '/mcp/authorize'].includes(path)
      ? redirect! : user.operator ? '/operator' : user.admin ? '/admin' : '/home';
  }

  private async cancelEntry(): Promise<void> {
    this.profiles.setActiveUserId('');
    await this.session.logout();
  }

  private reactivate(user: UserDto): Promise<UserDto | null> {
    // Same eligibility and status restoration as the native account menu.
    const deletedAtMs = Date.parse(`${user.deletedAtIso ?? ''}`.trim());
    if (Number.isFinite(deletedAtMs) && Date.now() - deletedAtMs > 30 * 24 * 60 * 60 * 1000) {
      return this.cancelEntry().then(() => { this.error.set('This account can no longer be reactivated.'); return null; });
    }
    return new Promise(resolve => {
      this.dialogs.open({
        title: 'reactivate.account.question',
        message: this.i18n.translateParams('account.reactivation.message', { productName: this.deployment.branding().productName }),
        cancelLabel: 'cancel', confirmLabel: 'Reactivate', busyConfirmLabel: 'Reactivating...',
        confirmTone: 'accent', allowBackdropClose: false, allowEscapeClose: false,
        failureMessage: 'account.reactivate.error',
        onCancel: async () => { await this.cancelEntry(); resolve(null); },
        onConfirm: async () => {
          const previous = user.previousProfileStatus;
          const profileStatus = previous && ['blocked', 'friends only', 'inactive', 'public'].includes(previous) ? previous : 'public';
          const saved = await (await this.loadUsersService()).saveUserProfile({ ...user, profileStatus, previousProfileStatus: null, deletedAtIso: null });
          if (!saved) throw new Error('Unable to reactivate account.');
          resolve(saved);
        }
      });
    });
  }

}
