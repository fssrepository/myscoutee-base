import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { ACTIVE_PROFILE } from '../../../base/application-services';
import { SessionService } from '../../../base/services/accounts/session.service';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';
import { DEVICE_REGISTRATIONS_ROUTE } from '../../../contracts/accounts/device-registration.interface';
import { HttpDeviceRegistrationsService } from '../accounts/device-registrations.service';
import { HttpChatsService } from '../chat/chats.service';
import { HttpNotificationsService } from './notifications.service';

it('uses the same origin for a notification, its chat and device registration without a deployment API override', async () => {
  const apiBaseUrl = environment.apiBaseUrl;
  const get = vi.fn().mockReturnValue(of(null));
  const post = vi.fn().mockReturnValue(of(null));
  try {
    Reflect.deleteProperty(environment, 'apiBaseUrl');
    TestBed.configureTestingModule({providers: [
      {provide: HttpClient, useValue: {get, post}},
      {provide: RouteDelayService, useValue: {withRequestTimeout: (_route: string, operation: Promise<unknown>) => operation}},
      {provide: ACTIVE_PROFILE, useValue: {activeUserId: () => 'me', getUserProfile: () => null}},
      {provide: SessionService, useValue: {}}
    ]});
    await TestBed.inject(HttpNotificationsService).queryPage('me', {page: 0, pageSize: 10});
    await TestBed.inject(HttpChatsService).queryActivitiesChatPage('me', {page: 0, pageSize: 10});
    const device = { userId: 'me', deviceId: 'phone', platform: 'android-native' as const, notificationsEnabled: true };
    await TestBed.inject(HttpDeviceRegistrationsService).upsert(device);
    expect(get.mock.calls.map(([url]) => url)).toEqual(['/api/notifications', '/api/activities/chats/page']);
    expect(post).toHaveBeenCalledExactlyOnceWith('/api' + DEVICE_REGISTRATIONS_ROUTE, device);
  } finally {
    environment.apiBaseUrl = apiBaseUrl;
    TestBed.resetTestingModule();
  }
});
