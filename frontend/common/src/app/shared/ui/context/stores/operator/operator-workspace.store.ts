import { Injectable, inject } from '@platform/runtime';
import { OperatorSettings, operatorDraft } from './operator-settings';
import type { OperatorConfigurationDto, OperatorConfigurationSaveRequestDto } from '../../../../core/contracts/operator/operator.interface';
import { OperatorUpdateService } from '../../../../core/base/services/operator/operator-update.service';
import { OperatorConfigurationService } from '../../../../core/base/services/operator/operator-configuration.service';
import { DeploymentConfigurationService } from '../../../../core/base/services/platform/deployment-configuration.service';
import { UserProfileStore } from '../profile/user-profile.store';

@Injectable({ providedIn: 'root' })
export class OperatorWorkspaceStore extends OperatorSettings<OperatorConfigurationDto, OperatorConfigurationSaveRequestDto> {
  protected readonly updateService = inject(OperatorUpdateService);
  protected readonly service = inject(OperatorConfigurationService);
  protected readonly userProfileStore = inject(UserProfileStore);
  protected readonly deploymentConfiguration = inject(DeploymentConfigurationService);
  protected readonly configurationDraftFrom = operatorDraft;
}
