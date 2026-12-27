import { ROUTE_ADAPTERS } from '../../application-services';
import { Injectable, inject } from '@platform/runtime';
import { DEVICE_REGISTRATIONS_ROUTE, type DeviceRegistrationDto, type DeviceRegistrationRemovalDto } from '../../../contracts/accounts/device-registration.interface';
import { BaseRouteModeService } from '../platform/base-route-mode.service';

@Injectable({ providedIn: 'root' })
export class DeviceRegistrationsService extends BaseRouteModeService {
  private readonly transportAdapters = inject(ROUTE_ADAPTERS);

  private readonly local = this.transportAdapters.reference('LocalDeviceRegistrationsService');
  private readonly http = this.transportAdapters.reference('HttpDeviceRegistrationsService');

  get isLocal(): boolean { return this.isLocalRouteEnabled(DEVICE_REGISTRATIONS_ROUTE); }

  upsert(request: DeviceRegistrationDto): Promise<void> {
    return this.adapter.upsert(request);
  }

  remove(request: DeviceRegistrationRemovalDto): Promise<void> {
    return this.adapter.remove(request);
  }

  private get adapter() {
    return this.resolveRouteService(DEVICE_REGISTRATIONS_ROUTE, this.local, this.http);
  }
}
