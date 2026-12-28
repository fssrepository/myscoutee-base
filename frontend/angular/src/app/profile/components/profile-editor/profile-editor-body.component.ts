import { ChangeDetectionStrategy, Component, computed, input, Input, output } from '@angular/core';
import { profileStatusMenu } from '@common/app/shared/ui/converters/profile/profile-status-menu';
import type { ProfileStatus } from '@common/app/shared/core/common/constants';
import {
  AppMenuComponent, HeaderCardComponent, type AppMenuItem, type AppMenuItemSelectEvent, type HeaderCardModel
} from '@fssrepository/myscoutee-components';

@Component({
  selector: 'div[appProfileEditorBody]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppMenuComponent, HeaderCardComponent],
  host: { class: 'profile-editor-wrap' },
  styleUrl: './profile-editor-body.component.scss',
  template: `
    <div class="profile-editor-header-card">
      <app-header-card [model]="header" editGuideField="profile-photo" (edit)="edit.emit()" />
      @if (visibility(); as menu) {
        <app-menu class="profile-visibility" data-guide-field="profile-visibility" [attr.data-visibility]="profileStatus()"
          kind="select" layout="list" panelMode="anchored" panelAlign="end" title="visibility"
          [trigger]="menu.trigger" [items]="menu.items" [disabled]="visibilityDisabled"
          (itemSelect)="$event.context && visibilityChange.emit($event.context.status)" />
      }
      @if (actions.length) {
        <app-menu class="profile-api-integration-action" data-guide-field="profile-shortcuts" kind="inline" layout="row"
          [model]="{ actionSizing: 'content' }" [items]="actions" (itemSelect)="actionSelected.emit($event)" />
      }
    </div>
    <div class="profile-editor-scroll-area">
      <div class="profile-editor-flow-area">
        <ng-content select="app-form-flow" />
      </div>
    </div>
    <ng-content />
  `
})
export class ProfileEditorBodyComponent {
  @Input({ required: true }) header!: HeaderCardModel;
  readonly profileStatus = input<ProfileStatus | null>(null);
  protected readonly visibility = computed(() => {
    const status = this.profileStatus();
    return status === null ? null : profileStatusMenu(status);
  });
  @Input() visibilityDisabled = false;
  readonly visibilityChange = output<ProfileStatus>();
  @Input() actions: readonly AppMenuItem[] = [{
    id: 'profile-api-integration', kind: 'action', icon: 'api', label: 'integration.title',
    ariaLabel: 'integration.title', layout: 'action', compactOnMobile: true, palette: 'blue'
  }];
  readonly edit = output<void>();
  readonly actionSelected = output<AppMenuItemSelectEvent>();
}
