import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import { SessionService } from '../../base/services/accounts/session.service';
import { RouteDelayService } from '../../base/services/platform/route-delay.service';
import { HttpOperatorEmailService } from './email/operator-email.service';
import { HttpHelpCenterService } from './help/help-center.service';
import { HttpIntegrationService } from './integrations/integration.service';
import { HttpOperatorDeploymentService } from './operator/operator-deployment.service';
import { HttpDeploymentConfigurationService } from './platform/deployment-configuration.service';

describe('Deployment without an explicit HTTP base path', () => {
  const apiBase = environment.apiBaseUrl;
  afterEach(() => {
    environment.apiBaseUrl = apiBase;
    TestBed.resetTestingModule();
  });

  it('resolves public, member and operator requests under the same root-relative API', async () => {
    Reflect.deleteProperty(environment, 'apiBaseUrl');
    const get = vi.fn().mockReturnValue(of({}));
    TestBed.configureTestingModule({ providers: [
      { provide: HttpClient, useValue: { get } },
      { provide: SessionService, useValue: { currentSession: () => null } },
      { provide: RouteDelayService, useValue: { withRequestTimeout: (_route: string, operation: Promise<unknown>) => operation } }
    ] });
    await TestBed.inject(HttpDeploymentConfigurationService).loadBranding();
    await TestBed.inject(HttpHelpCenterService).loadState('help', 'en');
    await TestBed.inject(HttpIntegrationService).loadSettings();
    await TestBed.inject(HttpOperatorDeploymentService).loadConfiguration();
    await TestBed.inject(HttpOperatorEmailService).load();
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      '/api/deployment/configuration', '/api/help/active', '/api/integrations/settings',
      '/api/operator/configuration', '/api/operator/email-configuration'
    ]);
  });
});
