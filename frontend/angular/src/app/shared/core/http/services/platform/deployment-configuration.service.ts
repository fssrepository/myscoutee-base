import { AppUtils } from '../../../base/app-utils';
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';

import { environment } from '../../../../../../environments/environment';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';
import type {
  DeploymentConfigurationDto,
  DeploymentConfigurationServiceContract
} from '../../../contracts/platform/deployment-configuration.interface';

const DEPLOYMENT_CONFIGURATION_ROUTE = '/deployment/configuration';

@Injectable({
  providedIn: 'root'
})
export class HttpDeploymentConfigurationService<T extends DeploymentConfigurationDto = DeploymentConfigurationDto>
  implements DeploymentConfigurationServiceContract {
  private readonly http = inject(HttpClient);
  private readonly routeDelay = inject(RouteDelayService);
  private readonly apiBaseUrl = AppUtils.trimEndCharacters((environment.apiBaseUrl ?? '/api'), "/");

  async loadBranding(): Promise<T> {
    const response = await this.routeDelay.withRequestTimeout(
      DEPLOYMENT_CONFIGURATION_ROUTE,
      this.http.get<T>(
        `${this.apiBaseUrl}${DEPLOYMENT_CONFIGURATION_ROUTE}`
      ).toPromise(),
      'deployment.configuration.request.timeout'
    );
    if (!response) {
      throw new Error('deployment.configuration.response.unavailable');
    }
    return response;
  }
}
