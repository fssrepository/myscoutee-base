import { LandingGuideSurfaceDirective } from '../../../../entry/components/entry-landing/landing-guide-surface.directive';
import {
  ChangeDetectorRef,
  Component,
  EventEmitter,
  HostListener,
  Input,
  NgZone,
  Output,
  computed,
  effect,
  input,
  signal,
  untracked,
  inject,
  ChangeDetectionStrategy
} from '@angular/core';
import {
  CommonModule
} from '@angular/common';
import {
  MatButtonModule
} from '@angular/material/button';
import {
  MatRippleModule
} from '@angular/material/core';

import {
  DEMO_SELECTOR,
  DemoBootstrapSelectorStore,
  demoAutoSelection,
  demoSelectionAccepted,
  type DemoBootstrapSelectorMode,
  type DemoBootstrapSelectorState
} from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { AppUtils } from '@common/app/shared/core/base/app-utils';
import {
  IndicatorComponent,
  scheduleAfterPaint,
  type AppMenuItem,
  type AppMenuTrigger,
  PopupComponent,
  type PopupControl,
  type PopupMenuSelectEvent,
  type PopupModel,
  I18nPipe
} from '@fssrepository/myscoutee-components';

import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import type { BootstrapProcessState } from '@common/app/shared/core/base/services/platform/bootstrap.service';
import type { UserSelectorListItemDto } from '@common/app/shared/core/contracts/accounts/user.interface';

interface DemoUserRow {
  user: UserSelectorListItemDto;
  id: string;
  name: string;
  city: string;
  genderLabel: string;
  statusClass: string;
  statusLabel: string;
  avatar: { url: string; label: string; color: string } | null;
}

type DemoSelectorHeaderMenuItemId = 'new-profile';
type DemoSelectorRoleMenuItemId = DemoBootstrapSelectorMode;

interface DemoSelectorHeaderMenuContext {
  action: 'new-profile';
}

interface DemoSelectorRoleMenuContext {
  mode: DemoBootstrapSelectorMode;
}

type DemoSelectorPopupMenuContext = DemoSelectorHeaderMenuContext | DemoSelectorRoleMenuContext;

@Component({
  selector: 'app-demo-bootstrap-selector',
  standalone: true,
  imports: [LandingGuideSurfaceDirective,
    CommonModule,
    MatButtonModule,
    MatRippleModule,
    PopupComponent,
    IndicatorComponent,
    I18nPipe
  ],
  templateUrl: './demo-bootstrap-selector.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './demo-bootstrap-selector.component.scss'
})
export class DemoBootstrapSelectorComponent {
  private readonly i18n = inject(I18nService);
  private readonly demoBootstrapSelectorStore = inject(DemoBootstrapSelectorStore);
  private readonly selector = inject(DEMO_SELECTOR);
  private readonly usersService = this.selector.users;
  private readonly changeDetectorRef = inject(ChangeDetectorRef);
  private readonly ngZone = inject(NgZone);
  private contextRequest: DemoBootstrapSelectorState | null = null;
  private contextRequestToken = 0;
  private contextControlled = false;
  private contextSelectorSeedReady = false;
  private readonly selectedMode = signal<DemoBootstrapSelectorMode>('member');

  @Input() open = false;
  private readonly loadingState = signal(false);
  @Input() set loading(value: boolean) { this.loadingState.set(value); }
  get loading(): boolean { return this.loadingState(); }
  protected loadingPosition = 0;
  protected progress = 0;
  @Input() set loadingProgress(value: number) {
    this.progress = value;
    const progress = Number(value);
    this.loadingPosition = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress / 100)) : 0;
  }
  @Input() loadingLabel = "demo.bootstrap.loading";
  @Input() loadingStage: string = 'selector';
  protected loadingUserList = false;
  protected renderingUsers = false;
  @Input() errorMessage = '';
  private readonly submittingState = signal(false);
  @Input() set submitting(value: boolean) { this.submittingState.set(value); }
  get submitting(): boolean { return this.submittingState(); }
  private rows: DemoUserRow[] = [];
  protected visibleUsers: DemoUserRow[] = [];
  protected selectedUser: DemoUserRow | null = null;
  private selectedId = '';

  @Input() set users(users: UserSelectorListItemDto[]) {
    const accepts = this.contextRequest?.acceptsUser;
    const mode = this.selectedMode();
    this.visibleUsers = [];
    this.rows = users.map(user => {
      const url = AppUtils.mediaImageVariantUrl(user.avatarUrl, 'small');
      const label = user.initials?.trim() ?? '';
      const isNew = this.selector.isNewProfile(user);
      const avatar = (url || label) && !isNew
        ? { url, label, color: `user-color-${user.gender}` }
        : null;
      const status = (user.status ?? '').trim().toUpperCase();
      const tone = status === 'B' ? 'blocked' : status === 'D' ? 'deleted'
        : user.locationRequired ? 'location' : '';
      const row = {
        user, avatar, id: user.id.trim(), name: user.name.trim(), city: user.city.trim(),
        genderLabel: user.gender === 'woman' ? 'woman' : 'man',
        statusClass: tone ? `demo-user-item-${tone}` : '',
        statusLabel: tone ? `demo.selector.status.${tone}` : ''
      };
      if (!isNew && (!accepts || accepts(user, mode))) this.visibleUsers.push(row);
      return row;
    });
    this.refreshSelection();
  }

  readonly title = input('select.demo.user');
  readonly subtitle = input('demo.selector.subtitle');
  @Input() set selectedUserId(value: string) {
    this.selectedId = value.trim();
    this.refreshSelection();
  }

  private refreshSelection(): void {
    this.selectedUser = this.selectedId
      ? this.rows.find(row => row.id === this.selectedId) ?? null
      : null;
  }

  @Output() readonly closeRequested = new EventEmitter<void>();
  @Output() readonly retryRequested = new EventEmitter<void>();
  @Output() readonly userSelected = new EventEmitter<string>();
  @Output() readonly newProfileRequested = new EventEmitter<void>();

  constructor() {
    effect(() => {
      const request = this.demoBootstrapSelectorStore.demoBootstrapSelector();
      if (!request) {
        this.resetContextState();
        return;
      }
      untracked(() => this.openContextRequest(request));
    });
  }

  @HostListener('window:keydown.escape', ['$event'])
  protected onGlobalEscape(event: Event): void {
    if (!this.open || !this.contextRequest) {
      return;
    }
    const keyboardEvent = event as KeyboardEvent;
    if (keyboardEvent.defaultPrevented) {
      return;
    }
    keyboardEvent.stopPropagation();
    this.requestClose();
  }

  protected requestClose(): void {
    if (this.submitting) {
      return;
    }
    if (this.contextRequest) {
      this.contextRequest.onClose?.();
      return;
    }
    this.closeRequested.emit();
  }

  protected readonly popupModel = computed<PopupModel<DemoSelectorPopupMenuContext>>(() => {
    this.i18n.revision();
    const request = this.demoBootstrapSelectorStore.demoBootstrapSelector();
    const headerControls: PopupControl<DemoSelectorPopupMenuContext>[] = [];
    const newProfileItems = this.newProfileMenuItems();
    if (newProfileItems.length > 0) {
      headerControls.push({
        id: 'new-profile',
        kind: 'menu',
        menuKind: 'inline',
        items: newProfileItems
      });
    }
    const roleItems = this.selectorRoleMenuItems();
    if (roleItems.length > 0) {
      headerControls.push({
        id: 'selector-role',
        kind: 'menu',
        menuKind: 'select',
        trigger: this.selectorRoleMenuTrigger(),
        items: roleItems,
        panelAlign: 'end'
      });
    }
    return {
      title: request ? request.title ?? 'select.demo.user' : this.title(),
      subtitle: request ? request.subtitle ?? 'demo.selector.subtitle' : this.subtitle(),
      ariaLabel: "demo.selector.aria",
      closeAriaLabel: "demo.selector.close",
      size: 'wide',
      height: 'auto',
      headerLayout: 'document',
      headerTone: 'accent',
      headerPalette: 'green',
      headerTitleTone: 'neutral',
      bodyLayout: 'flush',
      headerControls,
      onClose: () => this.requestClose(),
      onMenuSelect: event => this.onPopupMenuSelect(event)
    };
  });

  protected requestUserSelect(userId: string): void {
    if (this.loading || this.submitting) {
      return;
    }
    if (this.contextRequest) {
      this.selectContextUser(userId);
      return;
    }
    this.userSelected.emit(userId);
  }

  protected requestRetry(): void {
    if (this.loading || this.submitting) {
      return;
    }
    if (this.contextRequest) {
      this.openContextRequest(this.contextRequest);
      return;
    }
    this.retryRequested.emit();
  }

  protected newProfileMenuItems(): readonly AppMenuItem<DemoSelectorHeaderMenuItemId, DemoSelectorHeaderMenuContext>[] {
    if (!this.newProfileAvailable()) {
      return [];
    }
    return [{
      id: 'new-profile',
      label: 'new.demo.profile',
      icon: 'person_add',
      kind: 'action',
      layout: 'action',
      compactOnMobile: true,
      palette: 'red',
      disabled: () => this.loading || this.submitting,
      ariaLabel: "demo.profile.create.aria",
      context: { action: 'new-profile' }
    }];
  }

  protected selectorRoleMenuTrigger(): AppMenuTrigger {
    return {
      label: this.selectorRoleLabel(this.selectedMode()),
      icon: this.selectorRoleIcon(this.selectedMode()),
      trailingIcon: 'expand_more',
      ariaLabel: "demo.selector.filter.aria",
      palette: this.selectorRolePalette(this.selectedMode()),
      layout: 'pill',
      disabled: () => this.submitting
    };
  }

  protected selectorRoleMenuItems(): readonly AppMenuItem<DemoSelectorRoleMenuItemId, DemoSelectorRoleMenuContext>[] {
    const modes = this.contextRequest?.selectableModes ?? [this.selectedMode()];
    if (modes.length <= 1) {
      return [];
    }
    return modes.map(mode => ({
      id: mode,
      label: this.selectorRoleLabel(mode),
      icon: this.selectorRoleIcon(mode),
      kind: 'radio',
      palette: this.selectorRolePalette(mode),
      surface: 'tinted',
      active: () => this.selectedMode() === mode,
      disabled: () => this.submitting,
      ariaLabel: this.i18n.translateParams('demo.selector.role.show.aria', { role: this.selectorRoleLabel(mode) }),
      context: { mode }
    }));
  }

  protected onPopupMenuSelect(event: PopupMenuSelectEvent<DemoSelectorPopupMenuContext>): void {
    if (event.control.id === 'new-profile') {
      if (event.itemSelect.context && 'action' in event.itemSelect.context) {
        this.requestNewProfile();
      }
      return;
    }
    const context = event.itemSelect.context;
    const mode = context && 'mode' in context ? context.mode : event.itemSelect.id;
    this.selectContextMode(mode as DemoBootstrapSelectorMode);
  }

  protected readonly userListLoadDurationMs = 3000;

  private openContextRequest(request: DemoBootstrapSelectorState): void {
    const requestToken = ++this.contextRequestToken;
    this.contextRequest = request;
    this.contextControlled = true;
    this.contextSelectorSeedReady = false;
    this.commit(() => {
      this.open = true;
      this.renderingUsers = false;
      this.selectedMode.set(request.mode);
      this.users = request.users?.map(user => ({ ...user })) ?? [];
      this.loading = true;
      this.loadingUserList = false;
      this.loadingProgress = 0;
      this.loadingLabel = "demo.bootstrap.loading";
      this.loadingStage = 'selector';
      this.errorMessage = '';
      this.submitting = false;
      this.selectedUserId = '';
    });
    void this.loadContextUsers(request, requestToken, request.mode, true);
  }

  private async loadContextUsers(
    request: DemoBootstrapSelectorState,
    requestToken: number,
    mode: DemoBootstrapSelectorMode,
    showSelectorProgress: boolean
  ): Promise<void> {
    await this.waitForPopupPaint();
    if (!this.currentContextRequest(requestToken)) {
      return;
    }
    try {
      if (this.usersService.localModeEnabled && !this.contextSelectorSeedReady) {
        const seedBootstrap = await this.selector.seed();
        if (showSelectorProgress) {
          await seedBootstrap.ensureDemoSelectorReady(this.selectorSeedMode(request), state => {
            if (!this.currentContextRequest(requestToken)) {
              return;
            }
            this.commit(() => {
              this.loadingUserList = false;
              this.loadingProgress = state.percent;
              this.loadingLabel = state.label;
              this.loadingStage = state.stage;
            });
          });
        } else {
          this.commit(() => {
            this.loadingUserList = true;
            this.loadingProgress = 0;
            this.loadingLabel = this.i18n.translateParams('demo.users.loading', { role: this.selectorRoleLabel(mode).toLowerCase() });
            this.loadingStage = 'users';
          });
          await seedBootstrap.ensureDemoSelectorReady(this.selectorSeedMode(request));
        }
        this.contextSelectorSeedReady = true;
        if (showSelectorProgress) {
          await this.waitForPhaseReadyBlink();
        }
      }
      if (!this.currentContextRequest(requestToken)) {
        return;
      }
      let users = mode === request.mode
        ? request.users?.map(user => ({ ...user })) ?? null
        : null;
      if (!users) {
        this.commit(() => {
          this.loadingUserList = true;
          this.loadingProgress = 0;
          this.loadingLabel = this.i18n.translateParams('demo.users.loading', { role: this.selectorRoleLabel(mode).toLowerCase() });
          this.loadingStage = 'users';
        });
        users = await this.usersService.loadAvailableDemoUsers(mode);
      }
      if (!this.currentContextRequest(requestToken)) {
        return;
      }
      const autoSelectedUser = demoAutoSelection(users, mode, request);
      this.commit(() => {
        this.selectedMode.set(mode);
        this.users = users;
        this.errorMessage = '';
        this.renderingUsers = autoSelectedUser === undefined && this.visibleUsers.length > 0;
        if (!this.renderingUsers) this.loadingUserList = false;
      });
      if (autoSelectedUser !== undefined) {
        if (!autoSelectedUser) {
          this.commit(() => {
            this.loading = false;
            this.loadingUserList = false;
            this.loadingProgress = 0;
            this.loadingLabel = "demo.selector.retry";
            this.loadingStage = 'selector';
            this.errorMessage = 'demo.session.open.error';
          });
          return;
        }
        this.selectContextUser(autoSelectedUser.id, requestToken);
        return;
      }
      // commit() renders the complete grid behind the existing progress overlay.
      if (this.renderingUsers && typeof requestAnimationFrame === 'function') {
        await new Promise<void>(resolve => scheduleAfterPaint(resolve));
        if (!this.currentContextRequest(requestToken)) return;
      }
      this.commit(() => {
        this.renderingUsers = false;
        this.loadingUserList = false;
        this.loading = false;
      });
    } catch {
      if (!this.currentContextRequest(requestToken)) {
        return;
      }
      this.commit(() => {
        this.loading = false;
        this.loadingUserList = false;
        this.loadingProgress = 0;
        this.loadingLabel = "demo.selector.retry";
        this.loadingStage = 'selector';
        this.errorMessage = "demo.selector.load.error";
      });
    }
  }

  private selectContextUser(userId: string, requestToken = this.contextRequestToken): void {
    if (!this.currentContextRequest(requestToken)) {
      return;
    }
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return;
    }
    if (!this.usersService.localModeEnabled) {
      this.commit(() => {
        this.submitting = true;
        this.selectedUserId = normalizedUserId;
        this.errorMessage = '';
      });
      void this.completeContextSelection(normalizedUserId, this.selectedMode(), requestToken);
      return;
    }
    this.commit(() => {
      this.submitting = true;
      this.selectedUserId = normalizedUserId;
      this.loading = true;
      this.loadingUserList = false;
      this.loadingProgress = 0;
      this.loadingLabel = "demo.session.preparing";
      this.loadingStage = 'session';
      this.errorMessage = '';
    });

    void this.prepareContextUser(normalizedUserId, this.selectedMode(), requestToken);
  }

  private selectContextMode(mode: DemoBootstrapSelectorMode): void {
    if (!this.contextRequest) {
      return;
    }
    const normalizedMode = mode === 'admin' || mode === 'operator' ? mode : 'member';
    if (normalizedMode === this.selectedMode() || this.submitting) {
      return;
    }
    if (!this.contextRequest.selectableModes.includes(normalizedMode)) {
      return;
    }
    const request = this.contextRequest;
    const requestToken = ++this.contextRequestToken;
    this.commit(() => {
      this.selectedMode.set(normalizedMode);
      this.users = [];
      this.selectedUserId = '';
      this.loading = true;
      this.loadingUserList = true;
      this.loadingProgress = 0;
      this.loadingLabel = this.i18n.translateParams('demo.users.loading', { role: this.selectorRoleLabel(normalizedMode).toLowerCase() });
      this.loadingStage = 'users';
      this.errorMessage = '';
    });
    void this.loadContextUsers(request, requestToken, normalizedMode, false);
  }

  private requestNewProfile(): void {
    if (this.loading || this.submitting) {
      return;
    }
    if (this.contextRequest) {
      this.selectContextNewProfile();
      return;
    }
    this.newProfileRequested.emit();
  }

  private selectContextNewProfile(): void {
    if (!this.contextRequest?.onNewProfile) {
      return;
    }
    const requestToken = this.contextRequestToken;
    this.commit(() => {
      this.submitting = true;
      this.selectedUserId = '';
      this.loading = false;
      this.loadingUserList = false;
      this.loadingProgress = 0;
      this.loadingLabel = 'Opening profile setup';
      this.loadingStage = 'session';
      this.errorMessage = '';
    });
    void this.completeContextNewProfileSelection(requestToken);
  }

  private async prepareContextUser(
    userId: string,
    mode: DemoBootstrapSelectorMode,
    requestToken: number
  ): Promise<void> {
    await this.waitForPopupPaint();
    if (!this.currentContextRequest(requestToken)) {
      return;
    }
    try {
      const onProgress = (state: BootstrapProcessState<string>) => {
        if (!this.currentContextRequest(requestToken)) {
          return;
        }
        this.commit(() => {
          this.loadingProgress = state.percent;
          this.loadingLabel = state.label;
          this.loadingStage = state.stage;
        });
      };
      if (this.usersService.localModeEnabled) {
        const seedBootstrap = await this.selector.seed();
        await seedBootstrap.ensureUserReady(userId, mode, onProgress);
      } else {
        await this.usersService.prepareDemoUserSession(userId, onProgress);
      }
      if (!this.currentContextRequest(requestToken)) {
        return;
      }
      this.commit(() => {
        this.loadingProgress = 100;
        this.loadingLabel = "demo.session.ready.title";
        this.loadingStage = 'sessionReady';
      });
      await this.waitForLoaderCompletionBeat();
      await this.completeContextSelection(userId, mode, requestToken);
    } catch {
      if (this.currentContextRequest(requestToken)) {
        this.resetContextSelectionFailure('Unable to open demo session.');
      }
    }
  }

  private async completeContextSelection(
    userId: string,
    mode: DemoBootstrapSelectorMode,
    requestToken: number
  ): Promise<void> {
    const request = this.currentContextRequest(requestToken);
    if (!request) {
      return;
    }
    // Keep the completed progress visible until the store closes the selector
    // after successful entry. Only a failed selection resets the loading state.
    try {
      const result = await request.onSelect(userId, mode, this.rows.find(({ user }) => user.id === userId)?.user);
      // A successful submission already closed its request in the store.
      // Only a rejection belonging to the current selector can update its error.
      if (demoSelectionAccepted(result) || !this.currentContextRequest(requestToken)) return;
      this.resetContextSelectionFailure(
        typeof result === 'string'
          ? result.trim()
          : 'demo.session.open.error'
      );
    } catch {
      if (this.currentContextRequest(requestToken)) {
        this.resetContextSelectionFailure('demo.session.open.error');
      }
    }
  }

  private async completeContextNewProfileSelection(requestToken: number): Promise<void> {
    const request = this.currentContextRequest(requestToken);
    if (!request?.onNewProfile) {
      return;
    }
    try {
      await request.onNewProfile();
      if (!this.currentContextRequest(requestToken)) {
        return;
      }
      this.commit(() => { this.submitting = false; });
    } catch {
      if (this.currentContextRequest(requestToken)) {
        this.resetContextSelectionFailure('Unable to open profile setup.');
      }
    }
  }

  private newProfileAvailable(): boolean {
    if (this.contextRequest) {
      return this.selectedMode() === 'member' && Boolean(this.contextRequest.onNewProfile);
    }
    return true;
  }

  private selectorSeedMode(request: DemoBootstrapSelectorState): DemoBootstrapSelectorMode | 'union' {
    return request.selectableModes.length > 1 ? 'union' : request.mode;
  }

  private selectorRoleLabel(mode: DemoBootstrapSelectorMode): string {
    return mode === 'admin' ? this.i18n.translate('admin.role.label') : mode === 'operator' ? this.i18n.translate('operator') : this.i18n.translate('member');
  }

  private selectorRoleIcon(mode: DemoBootstrapSelectorMode): string {
    return mode === 'admin'
      ? 'admin_panel_settings'
      : mode === 'operator'
        ? 'dns'
        : 'person';
  }

  private selectorRolePalette(mode: DemoBootstrapSelectorMode): 'blue' | 'green' | 'violet' {
    return mode === 'admin' ? 'blue' : mode === 'operator' ? 'violet' : 'green';
  }

  private resetContextSelectionFailure(message: string): void {
    this.commit(() => {
      this.loading = false;
      this.loadingUserList = false;
      this.submitting = false;
      this.selectedUserId = '';
      this.loadingProgress = 0;
      this.loadingLabel = "demo.bootstrap.loading";
      this.loadingStage = 'selector';
      this.errorMessage = message;
    });
  }

  private currentContextRequest(requestToken: number): DemoBootstrapSelectorState | null {
    if (!this.open || this.contextRequestToken !== requestToken) return null;
    // The host can close or replace the request before the selector effect catches up.
    const active = this.demoBootstrapSelectorStore.demoBootstrapSelector();
    return active === this.contextRequest ? active : null;
  }

  private resetContextState(): void {
    if (!this.contextControlled) {
      return;
    }
    this.contextRequestToken += 1;
    this.contextRequest = null;
    this.contextControlled = false;
    this.contextSelectorSeedReady = false;
    this.open = false;
    this.renderingUsers = false;
    this.loading = false;
    this.loadingUserList = false;
    this.loadingProgress = 0;
    this.loadingLabel = "demo.bootstrap.loading";
    this.loadingStage = 'selector';
    this.errorMessage = '';
    this.submitting = false;
    this.selectedUserId = '';
    this.users = [];
    this.selectedMode.set('member');
    this.changeDetectorRef.markForCheck();
  }

  private commit(update: () => void): void {
    this.ngZone.run(() => {
      update();
      this.changeDetectorRef.detectChanges();
    });
  }

  private waitForPopupPaint(): Promise<void> {
    return new Promise(resolve => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            setTimeout(resolve, 80);
          });
        });
        return;
      }
      setTimeout(resolve, 80);
    });
  }

  private waitForLoaderCompletionBeat(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 240));
  }

  private waitForPhaseReadyBlink(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 500));
  }
}
