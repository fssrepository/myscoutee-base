import { HttpDeviceRegistrationsService } from '../http/services/accounts/device-registrations.service';
import { HttpOperatorEmailService } from '../http/services/email/operator-email.service';
import { HttpNotificationsService } from '../http/services/notifications/notifications.service';

export const SHARED_HTTP_ADAPTERS = {
  HttpDeviceRegistrationsService,
  HttpNotificationsService,
  HttpOperatorEmailService
} as const;
