import { Component, HostListener, computed, effect, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { AppSetupStore } from '@common/app/shared/ui/context/stores/app/app-setup.store';
import {
  PopupComponent,
  type PopupModel,
  AppMenuComponent,
  type AppMenuItem,
  type AppMenuModel,
  type AppMenuItemSelectEvent,
  I18nPipe
} from '@fssrepository/myscoutee-components';

import { APP_SETUP_CONFIG } from '@common/app/shared/core/base/config';
import { PrivacyPolicyService } from '@common/app/shared/core/base/services/help/privacy-policy.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';

@Component({
  selector: 'app-setup-popup',
  imports: [PopupComponent, AppMenuComponent, I18nPipe, MatIconModule],
  templateUrl: './app-setup-popup.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './app-setup-popup.component.scss'
})
export class AppSetupPopupComponent {
  readonly store = inject(AppSetupStore);
  private readonly i18n = inject(I18nService);
  private readonly privacyVersion = inject(PrivacyPolicyService).activeVersionLabel;
  readonly helpOpen = signal(false);
  readonly actionModel: AppMenuModel = { actionSizing: 'content' };
  readonly browserActions: AppMenuItem[] = [{ id: 'open-browser', icon: 'open_in_browser',
    layout: 'action', label: 'app.setup.open.browser', palette: 'blue' }];
  readonly privacyActions = computed<AppMenuItem[]>(() => {
    const missing = this.store.privacyMissing();
    const version = this.privacyVersion();
    return [{ id: 'privacy', icon: 'policy', layout: 'pill', label: 'privacy',
      palette: missing ? 'blue' : 'green', counter: version || (missing ? 1 : null),
      counterPalette: missing ? 'red' : 'violet', disabled: this.store.actionPending() }];
  });
  readonly loginActions = computed<AppMenuItem[]>(() => [{
    id: 'next', layout: 'action', label: 'next', palette: 'violet',
    disabled: !this.store.loginNextEnabled(),
    progress: this.store.busy() && !this.store.activeControl() ? { state: 'loading', shape: 'button' } : null
  }]);
  readonly installedActions: AppMenuItem[] = [{ id: 'install', icon: 'install_desktop',
    layout: 'pill', label: 'install.app', palette: 'green', disabled: true }];
  readonly model = computed<PopupModel>(() => ({
    errorMessage: this.store.error() || (!this.store.locationSelected() ? 'entry.permissions.location.required' : null),
    title: 'app.setup.title', size: 'small', height: 'auto',
    mobilePresentation: 'fullscreen', headerTone: 'accent', headerPalette: 'violet',
    showClose: true, closeOnBackdrop: false, backdropTone: 'dim',
    headerActions: [{ id: 'help', guideFieldId: 'help', icon: 'question_mark', palette: 'blue',
      ariaLabel: this.i18n.translate('app.setup.help.title') }],
    onAction: () => this.helpOpen.set(true)
  }));
  readonly helpModel: PopupModel = {
    title: 'app.setup.help.title', size: 'default', height: 'auto',
    headerTone: 'accent', headerPalette: 'blue', showClose: true,
    backdropTone: 'dim'
  };
  private readonly allHelpSections = [
    { id: 'location', icon: 'location_on', tone: 'blue' },
    { id: 'notifications', icon: 'notifications', tone: 'violet' },
    { id: 'install', icon: 'install_mobile', tone: 'green' },
    { id: 'blocked', icon: 'block', tone: 'rose' },
    { id: 'android', icon: 'android', tone: 'teal' },
    { id: 'ios', icon: 'phone_iphone', tone: 'orange' }
  ] as const;
  readonly helpSections = computed(() => this.store.pwa.nativeContainer
    ? this.allHelpSections.filter(section => section.id !== 'install')
    : this.allHelpSections);
  readonly toggles = computed<AppMenuItem[]>(() => {
    const items: AppMenuItem[] = [{ id: 'location', kind: 'toggle', layout: 'pill', icon: 'location_on',
      label: 'app.setup.location',
      palette: 'blue',
      togglePalette: this.store.locationSelected() && this.store.locationAvailable() ? 'green' : this.store.locationPermission() === 'denied' ? 'red' : this.store.locationSelected() ? 'blue' : 'slate',
      checked: this.store.locationSelected(),
      showToggleIndicator: true,
      progress: this.controlProgress('location'),
      disabled: this.store.actionPending() || this.store.locationPermissionPending() }];
    items.push({ id: 'notifications', kind: 'toggle', layout: 'pill', icon: 'notifications',
      label: 'app.setup.notifications',
      palette: 'violet',
      togglePalette: this.store.notificationsSelected() && this.store.messaging.notificationPermission() === 'granted' ? 'green' : this.store.messaging.notificationPermission() === 'denied' ? 'red' : this.store.notificationsSelected() ? 'blue' : 'slate',
      checked: this.store.notificationsSelected(),
      showToggleIndicator: true,
      progress: this.controlProgress('notifications'),
      disabled: this.store.actionPending()
        || this.store.notificationConfigurationPending() || !this.store.messaging.notificationsConfigured });
    return items;
  });
  readonly installActions = computed<AppMenuItem[]>(() => [
    { id: 'install', icon: 'install_desktop',
      layout: 'pill' as const, label: 'install.app', palette: 'violet' as const,
      disabled: !this.store.pwa.installAvailable() || this.store.actionPending() || this.store.pwa.installActionPending(),
      progress: { state: this.store.pwa.installBusy() ? 'loading' as const : null } }
  ]);
  private controlProgress(control: 'location' | 'notifications'): AppMenuItem['progress'] {
    const active = this.store.activeControl() === control;
    if (active && this.store.actionPending()) {
      return { state: 'loading', shape: 'button',
        ...(this.store.busy() ? { durationMs: APP_SETUP_CONFIG.locationRequestTimeoutMs } : {}) };
    }
    if (active && this.store.error()) return { state: 'error', shape: 'button' };
    return active && this.store.saveSucceeded() ? { state: 'success', shape: 'button', durationMs: 1000 } : null;
  }

  constructor() {
    effect(() => {
      if (!this.store.isOpen()) this.helpOpen.set(false);
    });
  }

  @HostListener('window:focus')
  refreshPermissions(): void {
    if (this.store.isOpen()) void this.store.refreshPermissions();
  }

  toggle(event: AppMenuItemSelectEvent): void {
    if (this.store.actionPending()) return;
    if (event.id === 'location') {
      this.store.toggleLocation();
    } else if (event.id === 'notifications') {
      this.store.toggleNotifications();
    }
  }

  action(event: AppMenuItemSelectEvent): void {
    if (event.id === 'next' && this.store.loginNextEnabled()) void this.store.allow('next');
    else if (event.id === 'install') this.store.install();
    else if (event.id === 'open-browser') this.store.pwa.openInBrowser();
    else if (event.id === 'privacy') this.store.openPrivacy();
  }
}
