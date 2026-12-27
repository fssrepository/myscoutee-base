import { TestBed } from '@platform/testing';
import { DEVICE_DATABASE } from '../../../../base/application-services';
import { RouteDelayService } from '../../../../base/services/platform/route-delay.service';
import { DEVICE_REGISTRATIONS_ROUTE } from '../../../../contracts/accounts/device-registration.interface';
import type { AppMemorySchema } from '../../../common/memory.schema';
import { LocalDeviceRegistrationsService } from './device-registrations.service';

describe('local device ownership', () => {
  const request = { userId: 'alex', deviceId: 'browser', platform: 'web-browser' as const, notificationsEnabled: true };
  const events: string[] = [];
  let service: LocalDeviceRegistrationsService;
  let state: AppMemorySchema;
  beforeEach(() => {
    events.length = 0;
    state = { users: { ids: ['alex', 'sam'], byId: { alex: { id: 'alex' }, sam: { id: 'sam' } } } } as unknown as AppMemorySchema;
    TestBed.configureTestingModule({ providers: [
      { provide: DEVICE_DATABASE, useValue: {
        whenReady: async () => { events.push('ready'); },
        write: (update: (value: AppMemorySchema) => AppMemorySchema) => {
          state = update(state);
          events.push('write');
        },
        flushToIndexedDb: async () => { events.push('flush'); }
      } },
      { provide: RouteDelayService, useValue: { waitForRouteDelay: async (route: string) => { events.push(route); } } }
    ] });
    service = TestBed.inject(LocalDeviceRegistrationsService);
  });
  afterEach(() => {
    vi.useRealTimers();
    TestBed.resetTestingModule();
  });

  it('updates the last visit without resetting registration or persisting push credentials', async () => {
    const first = '2026-03-04T10:00:00.000Z';
    const later = '2026-03-05T10:00:00.000Z';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(first));
    await service.upsert(request);
    expect(events).toEqual(['ready', DEVICE_REGISTRATIONS_ROUTE, 'write', 'flush']);
    vi.setSystemTime(new Date(later));
    await service.upsert({ ...request, platform: 'web-pwa', notificationsEnabled: false, firebaseToken: 'ephemeral' });
    expect(state.users.byId['alex'].devices).toEqual([{
      deviceId: 'browser', platform: 'web-pwa', notificationsEnabled: false, registeredAtIso: first, lastSeenAtIso: later
    }]);
  });

  it('moves only the current browser between accounts and ignores a late logout from its previous owner', async () => {
    await service.upsert({ ...request, deviceId: 'phone', platform: 'android-native' });
    await service.upsert(request);
    const previous = state;
    const second = { ...request, userId: 'sam' };
    await service.upsert(second);
    expect(previous.users.byId['alex'].devices).toHaveLength(2);
    expect(state.users.byId['alex'].devices?.map(device => device.deviceId)).toEqual(['phone']);
    expect(state.users.byId['sam'].devices?.map(device => device.deviceId)).toEqual(['browser']);
    const transferred = state;
    await service.remove(request);
    await service.remove({ ...request, userId: 'unknown' });
    expect(state).toBe(transferred);
    events.length = 0;
    await service.remove(second);
    expect(events).toEqual(['ready', DEVICE_REGISTRATIONS_ROUTE, 'write', 'flush']);
    expect(state.users.byId['sam'].devices).toEqual([]);
    expect(state.users.byId['alex']).toBe(transferred.users.byId['alex']);
  });

  it('rejects empty devices and unknown accounts before writing or flushing', async () => {
    const initial = state;
    await expect(service.upsert({ ...request, deviceId: '  ' })).rejects.toThrow('existing user and device');
    await expect(service.upsert({ ...request, userId: 'unknown' })).rejects.toThrow('existing user and device');
    expect(events).toEqual(['ready', DEVICE_REGISTRATIONS_ROUTE, 'ready', DEVICE_REGISTRATIONS_ROUTE]);
    expect(state).toBe(initial);
  });
});
