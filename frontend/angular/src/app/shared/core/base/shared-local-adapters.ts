import { LocalDeviceRegistrationsService } from '../local/source/services/accounts/device-registrations.service';
import { LocalOperatorEmailService } from '../local/source/services/email/operator-email.service';
import { LocalDeploymentConfigurationService } from '../local/source/services/platform/deployment-configuration.service';

export const SHARED_LOCAL_ADAPTERS = {
  LocalDeploymentConfigurationService,
  LocalDeviceRegistrationsService,
  LocalOperatorEmailService
} as const;
