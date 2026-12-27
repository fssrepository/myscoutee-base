import { TestBed } from '@platform/testing';
import { signal } from '@platform/runtime';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { IntegrationSettingsStore } from './integration-settings.store';
import { SessionService } from '../../../../core/base/services/accounts/session.service';
import { IntegrationService } from '../../../../core/base/services/integrations/integration.service';
import { ACTIVE_PROFILE } from '../../../../core/base/application-services';

describe('Integration settings draft and connection mutations', () => {
  afterEach(() => TestBed.resetTestingModule());
  const config = {baseUrl: '/api/integrations/v1', maxActiveTokens: 3, maxBatchSize: 1000, tokens: [], accessRevision: 0,
    mcp: {resource: '/mcp/private', maxClients: 3, remoteEnabled: false, clients: [], accessMode:'write'}};
  const client = {token: {id:'one', name:'Claude'}, redirectUri:'https://client/cb'};
  async function setup() {
    const owner = signal('owner');
    const account = signal('account');
    const api = { loadSettings: vi.fn().mockResolvedValue(config), saveSettings: vi.fn(),
      createMcpClient: vi.fn().mockResolvedValue({client, secret: 'once'}), revokeMcpClient: vi.fn().mockResolvedValue(undefined),
      createToken: vi.fn(), revokeToken: vi.fn() };
    TestBed.configureTestingModule({providers:[IntegrationSettingsStore,{provide:IntegrationService,useValue:api},{provide:ACTIVE_PROFILE,useValue:{activeUserId:owner}},{provide:SessionService,useValue:{activeUserId:account}}]});
    const store = TestBed.inject(IntegrationSettingsStore);TestBed.tick();await store.open();
    return {store,owner,account,api};
  }
  it('inserts and removes without reloading and clears a revoked secret', async () => {
    const {store,api}=await setup();
    expect(await store.create({name:'Claude',redirectUri:client.redirectUri})).toBe(true);
    expect(store.mcp()?.clients).toEqual([client]);expect(store.secret()).toBe('once');
    await store.revoke('one');expect(store.mcp()?.clients).toEqual([]);expect(store.secret()).toBe('');
    expect(api.loadSettings).toHaveBeenCalledTimes(1);
  });
  it('does not expose a previous profile’s delayed secret in the new profile', async () => {
    const {store,api,owner}=await setup();let finish!:(v:any)=>void;
    api.createMcpClient.mockReturnValue(new Promise(resolve=>finish=resolve));
    const creation=store.create({name:'Claude',redirectUri:client.redirectUri});
    owner.set('other');TestBed.tick();await Promise.resolve();
    finish({client,secret:'old-profile'});expect(await creation).toBe(false);
    expect(store.secret()).toBe('');expect(store.mcp()?.clients).toEqual([]);
  });
  it('keeps failed revocations visible so they can be retried', async () => {
    const {store,api}=await setup();await store.create({name:'Claude',redirectUri:client.redirectUri});
    api.revokeMcpClient.mockRejectedValueOnce(new Error('offline'));
    await expect(store.revoke('one')).rejects.toThrow();expect(store.mcp()?.clients).toEqual([client]);expect(store.busy()).toBe(false);
    await store.revoke('one');expect(store.mcp()?.clients).toEqual([]);
  });
  it('stages both MCP limits without transport and saves them in one parent request', async () => {
    const {store,api}=await setup();await store.create({name:'Claude'});
    store.changeAccess(null,'full');store.changeAccess('one','full');
    expect(store.dirty()).toBe(true);expect(api.saveSettings).not.toHaveBeenCalled();
    expect(api.loadSettings).toHaveBeenCalledTimes(1);
    api.saveSettings.mockResolvedValue({...config,accessRevision:1,mcp:{...config.mcp,accessMode:'full',clients:[{...client,token:{...client.token,accessMode:'full'}}]}});
    expect(await store.save()).toBe(true);
    expect(api.saveSettings).toHaveBeenCalledWith({accessRevision:0,mcpAccess:'full',clients:[{id:'one',accessMode:'full'}]}, false);
    expect(store.dirty()).toBe(false);
  });
  it('discards unsaved permissions on close and keeps failed saves as a retryable draft', async () => {
    const {store,api}=await setup();store.changeAccess(null,'blocked');
    api.saveSettings.mockRejectedValueOnce(new Error('offline'));
    expect(await store.save()).toBe(false);expect(store.dirty()).toBe(true);expect(store.access(null)).toBe('blocked');
    store.close();await store.open();expect(store.access(null)).toBe('write');expect(store.dirty()).toBe(false);
  });
  it('does not load any settings merely by constructing the store', async () => {
    const {store,api}=await setup();store.close();api.loadSettings.mockClear();TestBed.tick();
    expect(api.loadSettings).not.toHaveBeenCalled();
  });

  it('retains edited access and the original revision while reconciling added and revoked credentials', async () => {
    const {store, api} = await setup();
    await store.create({name: 'Claude'});
    store.changeAccess('one', 'read');
    store.changeAccess(null, 'blocked');
    const token = {id: 'archive', name: 'Archive', accessMode: 'full'};
    const created = {token, value: 'issued-once'};
    api.createToken.mockResolvedValueOnce(created);
    expect(await store.createApi('Archive', 30)).toEqual(created);
    expect(api.createToken).toHaveBeenCalledWith('Archive', 30, false);
    expect(store.settings()?.tokens).toEqual([token]);
    api.loadSettings.mockResolvedValueOnce({...config, accessRevision: 7, tokens: [token], mcp: {...config.mcp, clients: [client]}});
    await store.reload();
    expect(store.draft()).toEqual({accessRevision: 0, mcpAccess: 'blocked',
      clients: [{id: 'archive', accessMode: 'full'}, {id: 'one', accessMode: 'read'}]});
    await store.revokeApi('archive');
    expect(api.revokeToken).toHaveBeenCalledWith('archive', false);
    expect(store.settings()?.tokens).toEqual([]);
    expect(store.draft()?.clients).toEqual([{id: 'one', accessMode: 'read'}]);
    expect(store.secret()).toBe('once');
    expect(store.dirty()).toBe(true);
  });

  it('keeps administrator tokens bound to the session account across profile switches', async () => {
    const {store, api, owner, account} = await setup();
    const {baseUrl, maxActiveTokens, maxBatchSize} = config;
    api.loadSettings.mockResolvedValue({baseUrl, maxActiveTokens, maxBatchSize, tokens: []});
    await store.open(true);
    expect(store.mcp()).toBeNull();
    expect(store.access(null)).toBe('blocked');
    expect(store.dirty()).toBe(false);
    api.createToken.mockResolvedValueOnce({token: {id: 'admin'}, value: 'admin-token'});
    await store.createApi('Export', 7);
    expect(api.createToken).toHaveBeenCalledWith('Export', 7, true);
    owner.set('other-profile');
    TestBed.tick();
    expect(api.loadSettings).toHaveBeenCalledTimes(2);
    expect(store.access('admin')).toBe('write');
    await store.revokeApi('admin');
    expect(api.revokeToken).toHaveBeenCalledWith('admin', true);
    account.set('second-admin');
    TestBed.tick();
    expect(api.loadSettings).toHaveBeenCalledTimes(3);
    expect(api.loadSettings).toHaveBeenLastCalledWith(true);
    await Promise.resolve();
    expect(store.draft()).toEqual({accessRevision: 0, mcpAccess: 'blocked', clients: []});
  });

  it.each([{status: 409}, new Error('integration.access.conflict')])('recognizes a revision conflict and keeps the edit on screen (%s)', async failure => {
    const {store, api} = await setup();
    store.changeAccess(null, 'read');
    api.saveSettings.mockRejectedValueOnce(failure);
    expect(await store.save()).toBe(false);
    expect(store.error()).toBe('integration.access.conflict');
    expect(store.access(null)).toBe('read');
    expect(store.dirty()).toBe(true);
    store.changeAccess(null, 'write');
    expect(await store.save()).toBe(false);
    expect(api.saveSettings).toHaveBeenCalledTimes(1);
  });

  it('ignores a late reload failure, reports the current failure and releases controls for retry', async () => {
    const {store, api} = await setup();
    let reject!: (reason: Error) => void;
    api.loadSettings.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const previous = store.reload();
    store.changeAccess(null, 'blocked');
    expect(store.access(null)).toBe('write');
    expect(await store.createApi('Archive', 30)).toBeNull();
    expect(await store.save()).toBe(false);
    expect(api.createToken).not.toHaveBeenCalled();
    await store.reload();
    reject(new Error('old'));
    await previous;
    expect(store.error()).toBe('');
    api.loadSettings.mockRejectedValueOnce(new Error('offline'));
    await store.reload();
    expect(store.loading()).toBe(false);
    expect(store.error()).toBe('integration.load.failed');
    await store.reload();
    expect(store.error()).toBe('');
    store.close();
    expect(await store.createApi('Archive', 30)).toBeNull();
    expect(api.createToken).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'])('protects another profile from a late save that will %s', async outcome => {
    const {store, api, owner} = await setup();
    let finish!: () => void;
    api.saveSettings.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => outcome === 'resolve' ? resolve({...config, accessRevision: 5}) : reject(new Error('offline'));
    }));
    store.changeAccess(null, 'blocked');
    const pending = store.save();
    expect(await store.save()).toBe(false);
    store.changeAccess(null, 'full');
    expect(store.access(null)).toBe('blocked');
    owner.set('other');
    TestBed.tick();
    await Promise.resolve();
    store.changeAccess(null, 'read');
    finish();
    expect(await pending).toBe(false);
    expect(store.access(null)).toBe('read');
    expect(store.settings()?.accessRevision).toBe(0);
    expect(store.error()).toBe('');
    expect(store.busy()).toBe(false);
  });


  it('discards an old success after a newer refresh and ignores a pending menu selection after close', async () => {
    const {store, api} = await setup();
    let finish!: (settings: typeof config) => void;
    api.loadSettings.mockReturnValueOnce(new Promise<typeof config>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({...config, accessRevision: 3, mcp: {...config.mcp, accessMode: 'read'}});
    const old = store.reload();
    await store.reload();
    finish({...config, accessRevision: 2});
    await old;
    expect(store.settings()?.accessRevision).toBe(3);
    expect(store.access(null)).toBe('read');
    store.close();
    store.changeAccess(null, 'write');
    expect(store.draft()).toBeNull();
    expect(store.access(null)).toBe('blocked');
    expect(store.access('removed')).toBe('write');
    expect(await store.save()).toBe(false);
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('does not attach a rejected revocation to a newly opened account', async () => {
    const {store, api} = await setup();
    let fail!: (reason: Error) => void;
    api.revokeMcpClient.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const old = store.revoke('one');
    await store.open(true);
    fail(new Error('previous profile offline'));
    await expect(old).rejects.toThrow('previous profile offline');
    expect(store.error()).toBe('');
    expect(store.busy()).toBe(false);
    expect(store.settings()).toEqual(config);
  });

  it('preserves API-only settings if a pending client mutation finishes after MCP was withdrawn', async () => {
    const { api, store } = await setup();
    let finish!: () => void;
    api.createMcpClient.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ client, secret: 'once' });
    }));
    const pending = store.create({ name: 'Reports' });
    const apiOnly = { baseUrl: '/api/v1', tokens: [{ id: 'existing', accessMode: 'read' }] };
    api.loadSettings.mockResolvedValueOnce(apiOnly);
    await store.reload();
    finish();
    await pending;
    await store.revoke('one');
    expect(store.settings()).toEqual(apiOnly);
    expect(store.mcp()).toBeNull();
    expect(store.access('existing')).toBe('read');
    expect(store.secret()).toBe('');
  });

  it('does not fabricate a settings snapshot after loading fails and a token revocation completes', async () => {
    const { api, store } = await setup();
    api.loadSettings.mockRejectedValueOnce(new Error('offline'));
    await store.open();
    expect(store.error()).toBe('integration.load.failed');
    await store.revokeApi('old');
    expect(api.revokeToken).toHaveBeenCalledWith('old', false);
    expect(store.settings()).toBeNull();
    expect(store.draft()).toBeNull();
    await store.reload();
    expect(store.settings()).toEqual(config);
  });
});
