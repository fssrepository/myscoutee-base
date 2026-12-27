import { ROUTE_ADAPTERS } from '../../application-services';
import { Injectable, inject } from '@platform/runtime';
import { BaseRouteModeService } from '../platform/base-route-mode.service';
import type { OperatorEmailSave } from '../../../contracts/email/operator-email.interface';
@Injectable({ providedIn: 'root' })
export class OperatorEmailService extends BaseRouteModeService {
  private readonly transportAdapters = inject(ROUTE_ADAPTERS);

  private readonly http = this.transportAdapters.reference('HttpOperatorEmailService');
  private readonly local = this.transportAdapters.reference('LocalOperatorEmailService');
  private get source() { return this.resolveRouteService('/operator/email-configuration', this.local, this.http); }
  load() { return this.source.load(); }
  save(request: OperatorEmailSave) { return this.source.save(request); }
}
