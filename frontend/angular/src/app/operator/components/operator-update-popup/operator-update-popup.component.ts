import { ChangeDetectionStrategy, Component, computed, inject, OnInit, output } from '@angular/core';
import {
  AppMenuComponent, type AppMenuItemSelectEvent, IndicatorComponent, PopupComponent,
  type PopupModel, I18nPipe
} from '@fssrepository/myscoutee-components';
import { OperatorWorkspaceStore } from '@common/app/shared/ui/context/stores/operator/operator-workspace.store';
import type { UpdateAction } from '@common/app/shared/ui/context/stores/operator/operator-settings';
import { OperatorUpdateStatusComponent, operatorUpdateActions } from './operator-update-status.component';

@Component({
  selector: 'app-operator-update-popup',
  imports: [OperatorUpdateStatusComponent, IndicatorComponent, AppMenuComponent, PopupComponent, I18nPipe],
  templateUrl: './operator-update-popup.component.html',
  styleUrl: './operator-update-popup.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class OperatorUpdatePopupComponent implements OnInit {
  readonly closed = output<void>();
  protected readonly workspace = inject(OperatorWorkspaceStore);
  protected readonly busy = computed(() => this.workspace.busyAction() !== null);
  protected readonly loading = computed(() =>
    this.workspace.busyAction() === 'load-update' && !this.workspace.deploymentUpdate()
  );
  protected readonly popup = computed<PopupModel>(() => ({
    title: 'operator.action.updates', subtitle: 'operator.update.subtitle',
    ariaLabel: 'operator.action.updates', closeAriaLabel: 'operator.popup.close',
    size: 'small', height: 'auto', mobilePresentation: 'compact',
    headerTone: 'accent', headerPalette: 'teal', backdropTone: 'dim',
    bodyLayout: 'default', onClose: () => this.closed.emit()
  }));
  protected readonly actionItems = computed(() => operatorUpdateActions(this.workspace));

  ngOnInit(): void {
    this.workspace.clearFeedback();
    void this.workspace.loadDeploymentUpdate();
  }

  protected async onAction(event: AppMenuItemSelectEvent<string, { action: UpdateAction }>): Promise<void> {
    if (event.context) await this.workspace.runUpdateAction(event.context.action);
  }
}
