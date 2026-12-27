import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { Observable, of } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { DEVICE_REGISTRATIONS_ROUTE } from '../../../contracts/accounts/device-registration.interface';
import { LocalDeviceRegistrationsService } from '../../../local/source/services/accounts/device-registrations.service';
import { DeviceRegistrationsService } from './device-registrations.service';
import { SessionService } from './session.service';

describe('Device registration routing', () => {
  const mode = environment.activitiesDataSource;
  const device = { userId: 'me', deviceId: 'phone', platform: 'android-native' as const, notificationsEnabled: true };
  const removal = { userId: device.userId, deviceId: device.deviceId };
  const local = { upsert: vi.fn(), remove: vi.fn() };
  const post = vi.fn(), request = vi.fn();
  let registrations: DeviceRegistrationsService;

  beforeEach(() => {
    vi.clearAllMocks();
    post.mockReturnValue(of(null));
    request.mockReturnValue(of(null));
    environment.activitiesDataSource = 'http';
    TestBed.configureTestingModule({ providers: [
      { provide: SessionService, useValue: {} },
      { provide: LocalDeviceRegistrationsService, useValue: local },
      { provide: HttpClient, useValue: { post, request } }
    ] });
    registrations = TestBed.inject(DeviceRegistrationsService);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    environment.activitiesDataSource = mode;
    vi.useRealTimers();
  });

  it('keeps device information in the request body and never delivers it to both stores', async () => {
    const url = environment.apiBaseUrl + DEVICE_REGISTRATIONS_ROUTE;
    expect(registrations.isLocal).toBe(false);
    await registrations.upsert({ ...device, firebaseToken: 'device-credential' });
    await registrations.remove({ ...removal, firebaseToken: 'device-credential' });
    expect(post).toHaveBeenCalledExactlyOnceWith(url, { ...device, firebaseToken: 'device-credential' });
    expect(request).toHaveBeenCalledExactlyOnceWith('delete', url, { body: { ...removal, firebaseToken: 'device-credential' } });
    environment.activitiesDataSource = 'local';
    expect(registrations.isLocal).toBe(true);
    await registrations.upsert(device);
    await registrations.remove(removal);
    expect(local.upsert).toHaveBeenCalledExactlyOnceWith(device);
    expect(local.remove).toHaveBeenCalledExactlyOnceWith(removal);
    expect(post).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(['upsert', 'remove'] as const)('cancels a hung %s request after three seconds without creating local state', async method => {
    vi.useFakeTimers();
    const release = vi.fn();
    const transport = method === 'upsert' ? post : request;
    transport.mockReturnValueOnce(new Observable(() => release));
    const pending = expect(registrations[method](device)).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(2999);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(release).toHaveBeenCalledOnce();
    expect(local.upsert).not.toHaveBeenCalled();
    expect(local.remove).not.toHaveBeenCalled();
  });
});
