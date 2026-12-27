import { Component, computed, effect, inject, output, untracked, ChangeDetectionStrategy } from '@angular/core';
import { OperatorHomeComponent, deploymentActions } from '../operator-home.component';
import { OperatorWorkspaceStore } from '@common/app/shared/ui/context/stores/operator/operator-workspace.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';

@Component({
  selector: 'app-operator-page', standalone: true,
  imports: [OperatorHomeComponent],
  template: `
    <div appOperatorHome [items]="actionItems()"
      (actionSelected)="actionSelected.emit($event)"></div>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './operator-page.component.scss'
})
export class OperatorPageComponent {
  readonly actionSelected = output<string>();
  protected readonly workspace = inject(OperatorWorkspaceStore);
  private readonly profiles = inject(UserProfileStore);
  constructor() {
    effect(() => {
      const userId = this.profiles.activeUserId();
      if (userId && this.profiles.activeUserIsOperator()) {
        untracked(() => { void this.workspace.preloadDeploymentUpdate(); });
      }
    });
  }
  protected readonly actionItems = computed(() =>
    deploymentActions(!!this.workspace.deploymentUpdate()?.updateAvailable));
}
