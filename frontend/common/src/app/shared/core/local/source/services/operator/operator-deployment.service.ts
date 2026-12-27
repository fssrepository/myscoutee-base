import { Injectable, Injector, inject } from '@platform/runtime';
import type { OperatorConfigurationSaveRequestDto } from '../../../../contracts/operator/operator.interface';
import type { OperatorDeploymentStateRecord } from '../../entity/operator/operator.entity';
import { LocalDeploymentConfigurationRepository } from '../../repositories/platform/deployment-configuration.repository';
import { LocalRoleNotificationsService } from '../notifications/role-notifications.service';
import { LocalDeploymentActions } from './local-deployment-actions';

@Injectable({ providedIn: 'root' })
export class LocalOperatorDeploymentService
  extends LocalDeploymentActions<OperatorDeploymentStateRecord, OperatorConfigurationSaveRequestDto> {
  protected readonly repository = inject(LocalDeploymentConfigurationRepository);
  private readonly injector = inject(Injector);

  protected get roleNotifications() {
    return this.injector.get(LocalRoleNotificationsService);
  }
}
