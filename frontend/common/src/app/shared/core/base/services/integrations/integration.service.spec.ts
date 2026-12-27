import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of, throwError } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { UserProfileStore } from '../../../../ui/context/stores/profile/user-profile.store';
import { LocalMemoryDb } from '../../../common/app.db';
import { UserDto } from '../../../contracts/accounts/user.interface';
import type { IntegrationSettingsUpdateDto, McpAuthorizationRequest } from '../../../contracts/integrations/integration.interface';
import { HttpIntegrationService } from '../../../http/services/integrations/integration.service';
import { USERS_TABLE_NAME, type UsersMemorySchema } from '../../../local/source/entity/accounts/user.entity';
import { LocalIntegrationRepository } from '../../../local/source/repositories/integrations/integration.repository';
import { LocalDeploymentConfigurationRepository } from '../../../local/source/repositories/platform/deployment-configuration.repository';
import { LocalIntegrationService } from '../../../local/source/services/integrations/integration.service';
import { ROUTE_ADAPTERS } from '../../application-services';
import { SessionService } from '../accounts/session.service';
import { RouteDelayService } from '../platform/route-delay.service';
import { IntegrationService } from './integration.service';

describe('IntegrationService API and MCP access', () => {
  const authorize: McpAuthorizationRequest = {
    clientId: 'client', redirectUri: 'https://client.example.test/return', resource: 'https://api.example.test/mcp/private',
    scope: 'read', responseType: 'code', codeChallenge: 'challenge', codeChallengeMethod: 'S256', state: 'original'
  };
  const client = { name: 'Reports', redirectUri: authorize.redirectUri };
  const request: IntegrationSettingsUpdateDto = { accessRevision: 0, mcpAccess: 'read', clients: [] };
  const http = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() };
  const readDeployment = vi.fn();
  const flushToIndexedDb = vi.fn();
  const waitForRouteDelay = vi.fn();
  let originalMode: 'http' | 'local';
  let accountId: string;
  let profileId: string;
  let service: IntegrationService;

  beforeEach(() => {
    originalMode = environment.activitiesDataSource;
    environment.activitiesDataSource = 'local';
    accountId = ' operator ';
    profileId = ' active ';
    const profile = Object.assign(new UserDto(), { id: 'active' });
    const admin = Object.assign(new UserDto(), { id: 'operator', admin: true });
    let state: UsersMemorySchema = { [USERS_TABLE_NAME]: { ids: ['active', 'operator'], byId: { active: profile, operator: admin } } };
    flushToIndexedDb.mockReset().mockResolvedValue(undefined);
    waitForRouteDelay.mockReset().mockResolvedValue(undefined);
    readDeployment.mockReset().mockResolvedValue(null);
    const db = {
      whenReady: async () => undefined,
      flushToIndexedDb,
      read: () => state,
      write: (change: (current: UsersMemorySchema) => UsersMemorySchema) => { state = change(state); }
    };
    for (const mock of Object.values(http)) mock.mockReset().mockReturnValue(of(undefined));
    const adapters = new Map<string, HttpIntegrationService | LocalIntegrationService>();
    TestBed.configureTestingModule({ providers: [
      IntegrationService, LocalIntegrationService, HttpIntegrationService, LocalIntegrationRepository,
      { provide: LocalMemoryDb, useValue: db },
      { provide: HttpClient, useValue: http },
      { provide: RouteDelayService, useValue: { waitForRouteDelay } },
      { provide: UserProfileStore, useValue: { activeUserId: () => profileId } },
      { provide: SessionService, useValue: { activeUserId: () => accountId } },
      { provide: LocalDeploymentConfigurationRepository, useValue: { read: readDeployment } },
      { provide: ROUTE_ADAPTERS, useValue: { reference: (id: string) => adapters.get(id) } }
    ] });
    adapters.set('LocalIntegrationService', TestBed.inject(LocalIntegrationService));
    adapters.set('HttpIntegrationService', TestBed.inject(HttpIntegrationService));
    service = TestBed.inject(IntegrationService);
  });

  afterEach(() => {
    environment.activitiesDataSource = originalMode;
    TestBed.resetTestingModule();
  });

  it('resolves display URLs without appending extra slashes, preserving empty or invalid input', () => {
    expect(service.absoluteBaseUrl(' ')).toBe('');
    expect(service.absoluteBaseUrl(' /api/integrations/v1/ ')).toBe(location.origin + '/api/integrations/v1');
    expect(service.absoluteBaseUrl(' https://api.example.test/v1/ ')).toBe('https://api.example.test/v1');
    expect(service.absoluteBaseUrl(' http://[invalid ')).toBe('http://[invalid');
  });

  it('keeps API and MCP credentials out of snapshots, checks revisions and persists changes and revocations', async () => {
    readDeployment.mockResolvedValue({ configuration: { integration: { publicBaseUrl: ' https://api.example.test/v1/ ' } } });
    const api = await service.createToken(' Reports ', 30);
    const mcp = await service.createMcpClient(client);
    expect(api.token.name).toBe('Reports');
    expect(mcp.secret).toBeTruthy();
    expect(flushToIndexedDb).toHaveBeenCalledTimes(2);
    const updated = await service.saveSettings({ ...request, clients: [
      { id: api.token.id, accessMode: 'blocked' }, { id: mcp.client.token.id, accessMode: 'read' }
    ] });
    expect(updated).toMatchObject({
      baseUrl: 'https://api.example.test/v1', accessRevision: 1,
      tokens: [{ id: api.token.id, accessMode: 'blocked' }],
      mcp: { resource: authorize.resource, accessMode: 'read', clients: [
        { redirectUri: client.redirectUri, token: { id: mcp.client.token.id, accessMode: 'read' } }
      ] }
    });
    expect(JSON.stringify(updated)).not.toContain(api.value);
    expect(JSON.stringify(updated)).not.toContain(mcp.secret);
    await expect(service.saveSettings(request)).rejects.toThrow('integration.access.conflict');
    expect(flushToIndexedDb).toHaveBeenCalledTimes(3);
    expect(await service.mcpSettings()).toEqual(updated.mcp);
    await service.revokeMcpClient(mcp.client.token.id);
    await service.revokeToken(api.token.id);
    expect(await service.loadSettings()).toMatchObject({ tokens: [], mcp: { clients: [] } });
    expect(flushToIndexedDb).toHaveBeenCalledTimes(6);
    expect(waitForRouteDelay.mock.calls.map(([url]) => url)).toEqual([
      '/integrations/tokens', '/integrations/settings', '/integrations/settings', '/integrations/tokens', '/integrations/settings'
    ]);
  });

  it('uses the account for administrative settings and the selected profile for ordinary settings', async () => {
    const created = await service.createToken('Admin', 1, true);
    const settings = await service.saveSettings({ ...request, clients: [{ id: created.token.id, accessMode: 'read' }] }, true);
    expect(settings).toMatchObject({ baseUrl: '/api/admin-client/v1', tokens: [{ id: created.token.id, accessMode: 'read' }] });
    expect(await service.loadSettings()).toMatchObject({ accessRevision: 0, tokens: [], mcp: { accessMode: 'blocked' } });
    await service.revokeToken(created.token.id);
    expect((await service.loadSettings(true)).tokens).toHaveLength(1);
    await service.revokeToken(created.token.id, true);
    expect((await service.loadSettings(true)).tokens).toEqual([]);
    accountId = 'active';
    await expect(service.loadSettings(true)).rejects.toThrow('admin.api.denied');
    await expect(service.createToken('Admin', 2, true)).rejects.toThrow('admin.api.denied');
    await expect(service.revokeToken(created.token.id, true)).rejects.toThrow('admin.api.denied');
  });

  it('never substitutes the session for a missing profile or the reverse', async () => {
    profileId = ' ';
    await expect(service.loadSettings()).rejects.toThrow('integration.user.missing');
    await expect(service.createMcpClient(client)).rejects.toThrow('integration.user.missing');
    profileId = 'active';
    accountId = '';
    await expect(service.saveSettings(request, true)).rejects.toThrow('integration.user.missing');
    expect(flushToIndexedDb).not.toHaveBeenCalled();
  });

  it('does not request remote MCP authorization or consent in local mode', async () => {
    await expect(service.mcpAuthorization(authorize)).rejects.toThrow('mcp.local.only');
    await expect(service.mcpConsent(authorize, true, 'active')).rejects.toThrow('mcp.local.only');
    expect(http.post).not.toHaveBeenCalled();
  });

  it.each(['', 'http://[invalid'])('resolves a same-origin API and MCP resource for unusable deployment URL "%s"', async url => {
    readDeployment.mockResolvedValue({ configuration: { integration: { publicBaseUrl: url } } });
    expect(await service.loadSettings()).toMatchObject({
      baseUrl: location.origin + '/api/integrations/v1', mcp: { resource: location.origin + '/mcp/private' }
    });
  });

  describe('server mode', () => {
    const api = environment.apiBaseUrl ?? '/api';
    beforeEach(() => { environment.activitiesDataSource = 'http'; });

    it.each([true, false])('uses separate API routes for settings and tokens with admin=%s', async admin => {
      const prefix = api + (admin ? '/admin/client-api' : '/integrations');
      const settings = { accessRevision: 0, tokens: [] };
      const updated = { accessRevision: 1, tokens: [] };
      const created = { token: { id: 'owner/token ?' } };
      http.get.mockReturnValue(of(settings));
      http.put.mockReturnValue(of(updated));
      http.post.mockReturnValue(of(created));
      expect(await service.loadSettings(admin)).toBe(settings);
      expect(http.get).toHaveBeenCalledWith(prefix + '/settings');
      expect(await service.saveSettings(request, admin)).toBe(updated);
      expect(http.put).toHaveBeenCalledWith(prefix + '/settings', request);
      expect(await service.createToken(' Monitor ', 7, admin)).toBe(created);
      expect(http.post).toHaveBeenCalledWith(prefix + '/tokens', { name: 'Monitor', expiresInDays: 7 });
      await service.revokeToken(' owner/token ? ', admin);
      expect(http.delete).toHaveBeenCalledWith(prefix + '/tokens/owner%2Ftoken%20%3F');
      expect(flushToIndexedDb).not.toHaveBeenCalled();
    });

    it('sends unchanged authorization and profile choice, URL-encodes client IDs and passes through redirects', async () => {
      const prefix = api + '/integrations/mcp';
      const redirect = { url: client.redirectUri + '?state=original' };
      const context = { profileId: 'active' };
      http.post.mockReturnValueOnce(of({ client })).mockReturnValueOnce(of(context)).mockReturnValue(of(redirect));
      await service.mcpSettings();
      expect(http.get).toHaveBeenCalledWith(prefix + '/settings');
      expect(await service.createMcpClient(client)).toEqual({ client });
      expect(http.post).toHaveBeenLastCalledWith(prefix + '/clients', client);
      expect(await service.mcpAuthorization(authorize)).toBe(context);
      expect(http.post).toHaveBeenLastCalledWith(prefix + '/authorization', authorize);
      expect(await service.mcpConsent(authorize, true, 'active')).toBe(redirect);
      expect(http.post).toHaveBeenLastCalledWith(prefix + '/consent', { authorization: authorize, approve: true, profileId: 'active' });
      await service.mcpConsent(authorize, false);
      expect(http.post).toHaveBeenLastCalledWith(prefix + '/consent', { authorization: authorize, approve: false, profileId: undefined });
      await service.revokeMcpClient('client/1#v');
      expect(http.delete).toHaveBeenCalledWith(prefix + '/clients/client%2F1%23v');
    });

    it('propagates server conflicts without applying access changes locally', async () => {
      const conflict = { status: 409 };
      http.put.mockReturnValue(throwError(() => conflict));
      await expect(service.saveSettings(request)).rejects.toBe(conflict);
      expect(flushToIndexedDb).not.toHaveBeenCalled();
    });
  });

  it('uses the same fallback origin for API display and local MCP resources before a window is available', async () => {
    vi.stubGlobal('location', undefined);
    try {
      expect(service.absoluteBaseUrl('/api/integrations/v1/')).toBe('http://localhost/api/integrations/v1');
      expect(await service.loadSettings()).toMatchObject({
        baseUrl: 'http://localhost/api/integrations/v1', mcp: { resource: 'http://localhost/mcp/private' }
      });
    } finally { vi.unstubAllGlobals(); }
  });
});
