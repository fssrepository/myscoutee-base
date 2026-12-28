import type { HelpCenterRevisionDto as GuideRevision } from '@common/app/shared/core/contracts/content/content.interface';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { ProfileEditorHostComponent } from '../../shared/ui/components/profile-editor-host/profile-editor-host.component';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import { backendUnavailable } from '@common/app/shared/core/common/backend-connectivity';
import { OperatorPageComponent } from '../../operator/components/operator-page/operator-page.component';
import { ProfileHeaderCardConverter } from '@common/app/shared/ui/converters/profile/profile-header-card.converter';
import { HomeHeaderComponent } from '../../home/components/home-header/home-header.component';
import { MatIconModule } from '@angular/material/icon';
import {OperatorUpdatePopupComponent} from '../../operator/components/operator-update-popup/operator-update-popup.component';
import {OperatorConfigurationPopupComponent} from '../../operator/components/operator-configuration-popup/operator-configuration-popup.component';
import { AppSetupStore } from '@common/app/shared/ui/context/stores/app/app-setup.store';
import { AppSetupPopupComponent } from '../../shared/ui/components/app-setup-popup/app-setup-popup.component';
import { ChatComponent } from './chat/chat.component';
import { toSignal } from '@angular/core/rxjs-interop';
import { NgComponentOutlet } from '@angular/common';
import type { MemberPage } from '../../../application';
import { Component, computed, effect, inject, signal, untracked, OnDestroy, HostListener, ChangeDetectionStrategy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AppMenuComponent, HeaderCardComponent, I18nPipe, DialogStore, FloatingLauncherComponent, PopupComponent, UiTaskScheduler, UiPollCoordinator, PopupPresenceStore, type AppMenuTrigger, type AppMenuItem, type HeaderCardModel, type AppMenuModel, type PopupModel } from '@fssrepository/myscoutee-components';
import { NotificationCenterStore } from '@common/app/shared/ui/context/stores/notification/notification-center.store';
import { NotificationCenterPopupComponent } from '../../shared/ui/components/notification-center-popup/notification-center-popup.component';
import { ExplanationLauncherComponent } from '../../shared/ui/components/explanation-popup/explanation-launcher.component';
import { HelpCenterService } from '@common/app/shared/core/base/services/help/help-center.service';
import { UsersService } from '@common/app/shared/core/base/services/accounts/users.service';
import { USER_BY_ID_LOAD_CONTEXT_KEY } from '@common/app/shared/core/base/services/accounts/account-actions';
import { PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';

import { ProfileStore } from '@common/app/shared/ui/context/stores/profile/profile.store';
import { ProfileSettingsPopupsComponent } from '../../profile/components/settings-popups/settings-popups.component';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { ProfileEditorStore } from '../../shared/ui/context/stores/profile/profile-editor.store';

@Component({
 selector: 'app-member-page', standalone: true,
 host: { '[attr.data-guide-surface]': "role === 'member' && page() === 'chat' ? 'chat' : 'home'" },
 imports: [ProfileEditorHostComponent, OperatorPageComponent, HomeHeaderComponent, MatIconModule, PopupComponent, OperatorUpdatePopupComponent,OperatorConfigurationPopupComponent, AppSetupPopupComponent, I18nPipe, NgComponentOutlet, ChatComponent, AppMenuComponent, HeaderCardComponent, ProfileSettingsPopupsComponent, NotificationCenterPopupComponent, ExplanationLauncherComponent, FloatingLauncherComponent],
 templateUrl: './member-page.component.html', changeDetection: ChangeDetectionStrategy.Eager,
 styleUrl: './member-page.component.scss'
})
export class MemberPageComponent implements OnDestroy {
 private readonly i18n = inject(I18nService);
 @HostListener('window:online')
 protected onWindowOnline(): void { this.runtime.setOnlineState(true); }
 @HostListener('window:offline')
 protected onWindowOffline(): void { this.runtime.setOnlineState(false); }
 private readonly route = inject(ActivatedRoute);
 protected readonly role = this.route.snapshot.data['role'];
 private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
 private readonly memberPages: readonly MemberPage[] = this.route.snapshot.data['memberPages'] ?? [];
 protected readonly selectedPage = computed(() => this.memberPages.find(item => item.menu.id === this.params().get('page')));
 protected readonly page = computed(() => this.params().get('page') === 'chat' ? 'chat' : this.selectedPage()?.menu.id ?? null);
 protected readonly pagePopup = computed<PopupModel>(() => ({
  ...this.selectedPage()!.popup(this.params(), this.router, this.route),
  onClose: () => this.changePage(null)
 }));
 protected readonly configurationOpen = signal(false);
 protected readonly updateOpen = signal(false);
 protected readonly menuOpen = signal(false);
 protected readonly notifications = inject(NotificationCenterStore);
 protected readonly guide = inject(ExplanationGuideService);
 protected readonly popups = inject(PopupPresenceStore);
 private readonly runtime = inject(AppRuntimeStore);
 private readonly activeUserLoadState = this.runtime.selectLoadingState(USER_BY_ID_LOAD_CONTEXT_KEY);
 private readonly privacy = inject(PrivacyPolicyService);
 private hydrationRequestKey = '';
 private hydrationRequestVersion = 0;
 private privacyConsentCheckKey = '';
 private privacyConsentCheckToken = 0;
 private readonly offlineAttentionDismissed = signal(false);
 protected readonly connectionOffline = computed(() => !this.runtime.isOnline() || backendUnavailable());
 protected readonly floatingLauncherZIndex = computed(() => Math.max(24060, this.popups.topLayer() + 2));
 protected readonly notificationAttentionVisible = computed(() =>
  !this.notifications.muted() && !this.profiles.activeUserLocationMissing()
   && (this.notifications.attentionVisible() || (this.connectionOffline()
    && !this.offlineAttentionDismissed() && !this.notifications.isOpen())));
 protected readonly notificationAttentionTrigger = computed<AppMenuTrigger>(() => ({
  id: 'notification-attention', icon: this.connectionOffline() ? 'cloud_off' : 'notifications_active',
  palette: this.connectionOffline() ? 'offline' : 'violet', action: 'custom', hideLabel: true,
  counter: this.notifications.unreadCount() > 0 ? { value: this.notifications.unreadCount(), max: 99 } : null,
  ariaLabel: this.notificationLauncherAriaLabel() + (this.connectionOffline() ? ' — Offline' : '')
 }));
 protected readonly headerActions = computed<readonly AppMenuItem[]>(() => [
  { id: 'notifications', label: "notifications",
    disabled: this.notifications.permissionActionPending() || this.profiles.activeUserLocationMissing(),
    progress: { state: this.notifications.permissionBusy() ? 'loading' : null },
    icon: this.connectionOffline() ? 'cloud_off' : this.profiles.activeUserLocationMissing() || this.notifications.muted() ? 'notifications_off' : 'notifications',
    palette: this.connectionOffline() ? 'offline' : this.profiles.activeUserLocationMissing() || this.notifications.muted() ? 'slate' : this.notifications.unreadCount() > 0 ? 'violet' : 'neutral',
    counter: this.notifications.unreadCount() > 0 ? { value: this.notifications.unreadCount(), max: 99 } : null,
    counterTone: 'alert', ariaLabel: this.notificationLauncherAriaLabel() + (this.connectionOffline() ? ' — Offline' : '') },
  { id: 'explanations', label: "explanations", icon: 'tips_and_updates', kind: 'toggle',
    checked: this.guide.enabled(), ariaLabel: this.guide.enabled() ? "turn.explanations.off" : "turn.explanations.on" },
  { id: 'settings', label: "settings", icon: 'settings', ariaLabel: "open.settings.menu", items: this.settings() }
 ]);
 protected readonly settings = computed<readonly AppMenuItem[]>(() => [
  ...(this.role === 'member' ? [{ id: 'app-setup', label: 'install.app', icon: 'install_desktop', palette: this.setup.launcherPalette(), surface: 'tinted' as const }] : []),
  { id: 'help', label: "help", icon: 'help_outline', ariaLabel: "open.help" },
  { id: 'privacy', label: "privacy", icon: 'policy' },
  { id: 'terms', label: "terms", icon: 'rule' },
  ...(this.role === 'member' ? [{ id: 'delete-account', label: "delete.account", icon: 'delete_forever', palette: 'danger' as const }] : []),
  { id: 'logout', label: 'logout', icon: 'logout' }
 ]);
 protected readonly pages = computed<AppMenuModel>(() => ({
  layout: 'grid', groups: [{ id: 'activities', items: [
   ...this.memberPages.map(page => page.menu),
   { id: 'chat', icon: 'chat', label: 'chats', palette: 'blue', ariaLabel: "open.chat",
     counter: (this.profiles.activeUserProfile()?.activities.chats ?? 0) > 0
      ? { value: this.profiles.activeUserProfile()!.activities.chats!, max: 99 } : null }
  ] }]
 }));
 protected readonly avatar = computed<readonly AppMenuItem[]>(() => {
  const user = this.profiles.activeUserProfile();
  const session=this.session.session();
  const status = this.activeUserLoadState().status;
  const loading = (status === 'idle' || status === 'loading');
  const failed = (status === 'error' || status === 'timeout');
  const canToggle = !!user && !loading && !failed;
  const label = failed ? this.i18n.translate('game.profile.load.failed.title') : loading ? this.i18n.translate('loading.profile')
   : this.menuOpen() ? this.i18n.translate('menu.user.close.aria') : this.i18n.translate('menu.user.open.aria');
  return [{ id: 'navigator-avatar', kind: 'action', layout: 'image',
   imageUrl: user?.images?.[0], imageFallback: user?.initials, imageAlt: user?.name,
   ariaLabel: label, icon: loading ? 'schedule' : failed ? 'person_off' : '',
   palette: canToggle ? user?.gender === 'man' ? 'blue' : 'pink' : 'neutral', disabled: !canToggle,
   progress: loading || failed ? { state: failed ? 'error' : 'loading', shape: 'circle', durationMs: 3000 } : null }];
 });
 protected readonly header = computed<HeaderCardModel>(() => {
  const user = this.profiles.activeUserProfile();
  const session=this.session.session();
  if (!user) return { title: session?.kind === 'authenticated' ? session.profile.email : '', showEdit: false };
  const operator = this.role === 'operator';
  const model = ProfileHeaderCardConverter.convert(user, {
   admin: this.role === 'admin' || operator,
   headline: operator ? user.headline?.trim() || this.i18n.translate('operator.workspace.title') : undefined,
   showEdit: true, editAriaLabel: operator ? 'operator.profile.open' : 'profile.edit',
   showRing: this.editor.saving(), ringState: this.editor.error() ? 'error' : 'loading'
  });
  return operator ? { ...model, badgeLabel: 'OPERATOR', metaIcon: 'settings_input_component' } : model;
 });
 protected readonly setup = inject(AppSetupStore);
 protected readonly session = inject(SessionService);
 protected readonly profiles = inject(UserProfileStore);
 protected readonly editor = inject(ProfileEditorStore);
 protected readonly profile = inject(ProfileStore);
 private readonly help = inject(HelpCenterService);
 private readonly users = inject(UsersService);
 private readonly dialogs = inject(DialogStore);
 private readonly router = inject(Router);
 private readonly pollCoordinator = inject(UiPollCoordinator);
 private realtimeCursor: string | null = null;
 private readonly realtime = new UiTaskScheduler<string>({
  intervalMs: () => this.session.session() && this.profiles.activeUserId() ? this.users.realtimePollIntervalMs() : 0,
  state: () => this.profiles.activeUserId(), pollCoordinator: this.pollCoordinator, pollPriority: 'notification',
  task: async ({ state: userId, signal }) => {
   const token = this.notifications.captureUnreadSyncToken();
   const snapshot = await this.users.pollUserRealtimeSnapshot(userId, this.realtimeCursor, signal);
   if (!snapshot || signal?.aborted || this.profiles.activeUserId() !== userId) return;
   this.realtimeCursor = snapshot.cursor;
   const { chats, chat, contactRequestsPending, blockedCount } = snapshot.counters;
   this.profiles.patchUserActivityCounters(userId, {
    chats, chat, ...(contactRequestsPending == null ? {} : { contactRequestsPending }),
    ...(blockedCount == null ? {} : { blockedCount })
   });
   this.profiles.applyUserRealtimeNotificationDevices(userId, snapshot.notificationDevices);
   if (typeof snapshot.counters.notifications === 'number') this.notifications.applyRealtimeUnreadCount(token, snapshot.counters.notifications);
  }
 });
 constructor() {
  effect(() => {
   const session = this.session.session();
   if (!session) {
    this.hydrationRequestKey = '';
    ++this.hydrationRequestVersion;
    return;
   }
   const userId = session.kind === 'demo' ? session.userId : session.profile.id;
   const requestKey = `${session.kind}:${userId}`;
   if (this.hydrationRequestKey === requestKey) return;
   this.hydrationRequestKey = requestKey;
   untracked(() => { void this.hydrateUserAfterLogin(userId); });
  });
  effect(() => {
   const session = this.session.session();
   const user = this.profiles.activeUserProfile();
   const revision = this.privacy.activeRevision();
   if (!session) {
    this.privacyConsentCheckKey = '';
    ++this.privacyConsentCheckToken;
    untracked(() => this.profile.clearPrivacyConsentRequirement());
    return;
   }
   if (!user || !this.privacyConsentAccountId()) return;
   if (!revision) { untracked(() => { void this.privacy.prepareOpen(); }); return; }
   const key = `${user.id}::${revision.id}:v${revision.version}`;
   if (this.privacyConsentCheckKey === key) return;
   this.privacyConsentCheckKey = key;
   untracked(() => { void this.ensureActivePrivacyConsent(user.id, revision, key); });
  });
  effect(() => {
   this.setup.privacyMissing.set(this.profile.privacyConsentRequired());
   if (this.setup.privacyRequested()) {
    this.setup.privacyRequested.set(false);
    this.profile.openSettingsPopup('privacy');
   }
  });
  effect(() => { if (!this.connectionOffline()) this.offlineAttentionDismissed.set(false); });
  effect(() => {
   const target = this.params().get('notificationTarget');
   if (this.role !== 'operator' || target !== 'updates') return;
   untracked(() => {
    this.menuOpen.set(false);
    this.updateOpen.set(true);
    void this.router.navigate([], { relativeTo: this.route,
     queryParams: { notificationTarget: null }, queryParamsHandling: 'merge', replaceUrl: true });
   });
  });
  effect(() => {
   const user = this.profiles.activeUserProfile();
   untracked(() => user ? this.notifications.initialize(user.id, user.activities.notifications, user.notificationPreferences?.muted)
    : this.notifications.reset());
  });
  effect(onCleanup => {
   const unregister = untracked(() => this.guide.registerContext('home'));
   onCleanup(unregister);
  });
  effect(onCleanup => {
   if (this.role !== 'member' || this.page() !== 'chat') return;
   const unregister = untracked(() => this.guide.registerContext('chat'));
   onCleanup(unregister);
  });
  effect(onCleanup => {
   if (!this.menuOpen()) return;
   const unregister = untracked(() => this.guide.registerContext('navigation'));
   onCleanup(unregister);
  });
  effect(onCleanup => {
   const id = this.profiles.activeUserId();
   untracked(() => { this.realtimeCursor = null; if (id) this.realtime.restart({ immediate: true }); });
   onCleanup(() => this.realtime.stop({ abort: true }));
  });
 }
 private async hydrateUserAfterLogin(userId: string): Promise<void> {
  const requestVersion = ++this.hydrationRequestVersion;
  this.profiles.setActiveUserId(userId);
  try {
   const session = this.session.currentSession();
   const user = await this.users.loadUserById(session?.kind === 'authenticated' ? undefined : userId);
   if (!user || requestVersion !== this.hydrationRequestVersion) return;
   this.profiles.setActiveUserProfile(user);
  } catch {
   // UsersService owns the avatar's error state, as in the native side menu.
  }
 }
 private privacyConsentAccountId(): string {
  if (this.activeUserLoadState().status !== 'success') return '';
  const user = this.users.peekCurrentUser();
  return user?.id === this.profiles.activeUserProfile()?.id ? user?.id?.trim() ?? '' : '';
 }
 private async ensureActivePrivacyConsent(userId: string, revision: GuideRevision, checkKey: string): Promise<void> {
  const requestToken = ++this.privacyConsentCheckToken;
  const isCurrent = () => this.privacyConsentCheckToken === requestToken && this.privacyConsentCheckKey === checkKey;
  try {
   const consent = await this.privacy.loadConsent(userId, revision.id, revision.version);
   if (!isCurrent()) return;
   if (consent?.revisionId === revision.id && consent.revisionVersion >= revision.version) {
    this.profile.clearPrivacyConsentRequirement();
    return;
   }
   const synced = await this.privacy.syncAnonymousEntryConsent(userId, revision);
   if (!isCurrent()) return;
   if (synced) { this.profile.clearPrivacyConsentRequirement(); return; }
  } catch { if (!isCurrent()) return; }
  this.profile.requirePrivacyConsent(checkKey);
 }
 protected headerAction(id: string): void {
  if (id === 'notifications') this.openNotifications();
  else if (id === 'explanations') this.guide.toggleEnabled();
  else if (id !== 'settings') void this.selectSetting(id);
 }
 private notificationLauncherAriaLabel(): string {
  const count = Math.max(0, Math.trunc(Number(this.notifications.unreadCount()) || 0));
  return count > 0
   ? this.i18n.translateParams(this.notifications.muted() ? 'notifications.open.muted.count.aria' : 'notifications.open.count.aria', { count })
   : this.i18n.translate(this.notifications.muted() ? 'notifications.open.muted.aria' : 'notifications.open.aria');
 }
 protected openNotifications(event?: Event): void {
  event?.preventDefault();
  event?.stopPropagation();
  if (this.connectionOffline() || this.profiles.activeUserLocationMissing()) return;
  this.menuOpen.set(false);
  this.notifications.open();
 }
 protected dismissNotificationLauncher(): void {
  this.notifications.dismissAttention();
  this.offlineAttentionDismissed.set(true);
 }
 protected changePage(page: string | null): void {
  this.menuOpen.set(false);
  void this.router.navigate([], { relativeTo: this.route, queryParams: { page, chatId: null, chatRequests: null }, queryParamsHandling: 'merge' });
 }
 protected editProfile(): void { this.menuOpen.set(false); this.editor.begin(); }
 protected async selectSetting(id: string): Promise<void> {
  if (id === 'updates') { this.menuOpen.set(false); this.updateOpen.set(true); return; }
  if (id === 'configuration') { this.menuOpen.set(false); this.configurationOpen.set(true); return; }
  if (id === 'app-setup') { this.menuOpen.set(false); this.setup.open(); return; }
  if (id === 'logout') {
   this.dialogs.open({
    title: 'logout.question', message: this.profiles.activeUserProfile()?.name?.trim() || '',
    cancelLabel: "cancel", confirmLabel: "logout", confirmTone: 'accent',
    onConfirm: async () => {
     const userId = this.profiles.activeUserId();
     if (userId) {
      const result = await this.users.logoutUser(userId);
      if (!result.submitted) {
       this.dialogs.openInfo(result.message ?? 'account.logout.error', {
        title: "logout", confirmLabel: 'ok', confirmTone: 'neutral'
       });
       return;
      }
     }
     await this.logout(!!userId);
    }
   });
   return;
  }
  if (id === 'delete-account') {
   this.dialogs.open({
    title: "delete.account.question", message: this.profiles.activeUserProfile()?.name,
    warningMessage: 'account.deletion.retention.warning',
    cancelLabel: "cancel", confirmLabel: "delete", confirmTone: 'danger',
    onConfirm: async () => {
     try { await this.users.deleteUser(this.profiles.activeUserId()); }
     catch { this.dialogs.openInfo('account.delete.error', { title: "delete.account", confirmLabel: 'ok', confirmTone: 'danger' }); return; }
     await this.logout();
    }
   });
   return;
  }
  if (id === 'privacy' || id === 'terms' || id === 'help') {
   this.menuOpen.set(false);
   this.profile.openSettingsPopup(id);
   void this.help.preload(id).catch(() => this.dialogs.openInfo('document.load.failed', { title: 'content.load.error.title' }));
  }
 }
 protected async logout(sessionAlreadyRevoked = false): Promise<void> {
  await this.session.logout({ sessionAlreadyRevoked }); this.profiles.setActiveUserId(''); await this.router.navigateByUrl('/entry');
 }
 ngOnDestroy(): void {
  ++this.hydrationRequestVersion;
  ++this.privacyConsentCheckToken;
  this.setup.privacyMissing.set(null);
  this.setup.close(); this.realtime.destroy(); this.notifications.reset(); this.guide.closePopup();
 }
}
