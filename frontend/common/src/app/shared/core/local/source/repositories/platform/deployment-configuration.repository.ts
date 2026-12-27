import { Injectable, inject } from '@platform/runtime';

import { LocalMemoryDb } from '../../../../common/app.db';
import type { OperatorDeploymentStateRecord } from '../../entity/operator/operator.entity';
import type { DeploymentConfigurationDto } from '../../../../contracts/platform/deployment-configuration.interface';
import { DeploymentStore } from './deployment-store';

@Injectable({ providedIn: 'root' })
export class LocalDeploymentConfigurationRepository extends DeploymentStore<OperatorDeploymentStateRecord, DeploymentConfigurationDto> {
  protected readonly memoryDb = inject(LocalMemoryDb);
  protected readonly tableKey = 'deploymentConfiguration';

  protected async defaultConfiguration() {
    return (await import('../../../seed/data/deployment-configuration.json')).default;
  }

  protected project(configuration: OperatorDeploymentStateRecord['configuration']) {
    return this.branding(configuration);
  }
}
