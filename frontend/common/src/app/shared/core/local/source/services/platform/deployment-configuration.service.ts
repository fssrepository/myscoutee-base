import { Injectable, inject } from '@platform/runtime';

import {
  type DeploymentConfigurationDto,
  type DeploymentConfigurationServiceContract
} from '../../../../contracts/platform/deployment-configuration.interface';
import { RouteDelayService } from '../../../../base/services/platform/route-delay.service';
import { LOCAL_DEPLOYMENT_READER } from '../../../../base/application-services';

const DEPLOYMENT_CONFIGURATION_ROUTE = '/deployment/configuration';

@Injectable({
  providedIn: 'root'
})
export class LocalDeploymentConfigurationService
  implements DeploymentConfigurationServiceContract {
  private readonly readConfiguration = inject(LOCAL_DEPLOYMENT_READER);
  private readonly routeDelay = inject(RouteDelayService);

  async loadBranding(): Promise<DeploymentConfigurationDto> {
    const [, response] = await Promise.all([
      this.routeDelay.waitForRouteDelay(DEPLOYMENT_CONFIGURATION_ROUTE),
      this.readConfiguration()
    ]);
    return response;
  }
}
