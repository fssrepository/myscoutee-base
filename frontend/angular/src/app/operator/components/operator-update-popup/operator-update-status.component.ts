import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { I18nPipe, type AppMenuItem } from '@fssrepository/myscoutee-components';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import type {
  OperatorDeploymentUpdateDto
} from '@common/app/shared/core/contracts/operator/operator-update.interface';
import type { UpdateAction } from '@common/app/shared/ui/context/stores/operator/operator-settings';

export function operatorUpdateActions(workspace: {
  deploymentUpdate(): OperatorDeploymentUpdateDto | null;
  busyAction(): string | null;
  error(): string;
}): readonly AppMenuItem<string, { action: UpdateAction }>[] {
  const update = workspace.deploymentUpdate();
  const busyAction = workspace.busyAction();
  const busy = busyAction !== null;
  const error = workspace.error();
  const updateKnown = update !== null;
  const updateFailed = update?.progress.phase === 'FAILED' || !!error;
  const updateRunning = !!update && !error
    && !['IDLE', 'COMPLETED', 'FAILED'].includes(update.progress.phase);
  return [
    {
      id: 'operator-refresh-update',
      label: 'operator.update.refresh',
      icon: 'refresh',
      palette: 'blue',
      layout: 'action',
      disabled: busy || updateRunning,
      progress: busyAction === 'load-update'
        ? { state: 'loading', durationMs: 3000 }
        : null,
      context: { action: 'refresh-update' }
    },
    ...(!updateKnown || update?.updateAvailable || updateRunning || updateFailed ? [{
      id: 'operator-apply-update',
      label: 'operator.update.apply',
      icon: 'system_update_alt',
      palette: 'teal' as const,
      layout: 'action' as const,
      disabled: busy || updateRunning || (!updateKnown && !updateFailed),
      context: { action: 'apply-update' as const }
    }] : []),
    ...(update?.rollback || updateFailed || busyAction === 'rollback-update' ? [{
      id: 'operator-rollback-update',
      label: 'operator.update.rollback',
      icon: 'restore',
      palette: 'amber' as const,
      layout: 'action' as const,
      disabled: busy || updateRunning,
      context: { action: 'rollback-update' as const }
    }] : [])
  ];
}

@Component({
  selector: 'app-operator-update-status',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIconModule, I18nPipe],
  templateUrl: './operator-update-status.component.html',
  styleUrl: './operator-update-status.component.scss'
})
export class OperatorUpdateStatusComponent {
  readonly update = input.required<OperatorDeploymentUpdateDto>();
  private readonly i18n = inject(I18nService);
  protected readonly status = computed(() => {
    this.i18n.revision();
    const update = this.update();
    const progress = update.progress;
    return {
      ...update,
      phaseLabel: `operator.update.phase.${progress.phase.toLowerCase()}`,
      updatedLabel: update.lastUpdatedAt ? this.i18n.formatLocalDateTime(update.lastUpdatedAt) : '',
      downloaded: progress.bytesTotal > 0 ? this.i18n.formatBytes(progress.bytesDownloaded) : '',
      total: progress.bytesTotal > 0 ? this.i18n.formatBytes(progress.bytesTotal) : ''
    };
  });
}
