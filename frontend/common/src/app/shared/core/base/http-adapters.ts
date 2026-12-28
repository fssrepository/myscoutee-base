import { SHARED_HTTP_ADAPTERS } from './shared-http-adapters';
import { HTTP_ENTRY_ADAPTER_TYPES } from './http-entry-adapters';
import { HttpUsersService } from '../http/services/accounts/users.service';
import { HttpContactsService } from '../http/services/accounts/contacts.service';
import { HttpChatsService } from '../http/services/chat/chats.service';
import { HttpIntegrationService } from '../http/services/integrations/integration.service';
import { HttpOperatorDeploymentService } from '../http/services/operator/operator-deployment.service';

export const HTTP_ADAPTER_TYPES = {
  ...SHARED_HTTP_ADAPTERS,
  ...HTTP_ENTRY_ADAPTER_TYPES,
  HttpUsersService,
  HttpChatsService,
  HttpContactsService,
  HttpIntegrationService,
  HttpOperatorConfigurationService: HttpOperatorDeploymentService,
  HttpOperatorUpdateService: HttpOperatorDeploymentService
} as const;
