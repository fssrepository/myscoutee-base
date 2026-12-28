import { LocalOperatorDeploymentService } from '../local/source/services/operator/operator-deployment.service';
import { SHARED_LOCAL_ADAPTERS } from './shared-local-adapters';
import { LocalUsersService } from '../local/source/services/accounts/users.service';
import { LocalContactsService } from '../local/source/services/accounts/contacts.service';
import { LocalChatsService } from '../local/source/services/chat/chats.service';
import { LocalHelpCenterService } from '../local/source/services/help/help-center.service';
import { LocalIntegrationService } from '../local/source/services/integrations/integration.service';
import { LocalMediaService } from '../local/source/services/media/media.service';
import { LocalNotificationsService } from '../local/source/services/notifications/notifications.service';

export const LOCAL_ADAPTER_TYPES = {
  ...SHARED_LOCAL_ADAPTERS,
  LocalUsersService,
  LocalChatsService,
  LocalContactsService,
  LocalHelpCenterService,
  LocalIntegrationService,
  LocalMediaService,
  LocalNotificationsService,
  LocalOperatorConfigurationService: LocalOperatorDeploymentService,
  LocalOperatorUpdateService: LocalOperatorDeploymentService
} as const;
