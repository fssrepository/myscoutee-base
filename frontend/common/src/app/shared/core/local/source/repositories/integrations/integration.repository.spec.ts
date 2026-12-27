import { UserDto } from '../../../../contracts/accounts/user.interface';
import { TestBed } from '@platform/testing';
import { createEnvironmentInjector, runInInjectionContext } from '@platform/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMemoryDb } from '../../../../common/app.db';
import { LocalIntegrationRepository } from './integration.repository';
import { LocalUsersRepository } from '../accounts/users.repository';
import { LocalUsersMapper } from '../../mappers/accounts/user.mapper';
import { USERS_TABLE_NAME, type UserRecord } from '../../entity/accounts/user.entity';

describe('Local API access', () => {
  it('persists one access revision and rejects a foreign client without changing the draft owner', () => {
    let state: any = {[USERS_TABLE_NAME]: {ids:['owner','other'], byId:{
      owner:{id:'owner',languages:[],images:[]}, other:{id:'other',languages:[],images:[]}
    }}};
    const db={read:()=>state,write:(change:any)=>{state=change(state);}};
    const injector=createEnvironmentInjector([{provide:LocalMemoryDb,useValue:db}],null as any);
    const repo=runInInjectionContext(injector,()=>new LocalIntegrationRepository());
    const api=repo.createToken('owner','API',30),mcp=repo.createMcpClient('owner',{name:'MCP'});
    const foreign=repo.createToken('other','Other',30);
    expect(repo.mcpSettings('owner','/mcp/private').accessMode).toBe('blocked');
    const request={accessRevision:0,mcpAccess:'full' as const,clients:[{id:api.token.id,accessMode:'blocked' as const},{id:mcp.client.token.id,accessMode:'full' as const}]};
    expect(()=>repo.saveAccess('owner',{...request,clients:[...request.clients,{id:foreign.token.id,accessMode:'full'}]})).toThrow();
    expect(state[USERS_TABLE_NAME].byId.owner.integrationAccess).toBeUndefined();
    repo.saveAccess('owner',request);
    expect(repo.settings('owner','/api/integrations/v1').tokens[0].accessMode).toBe('blocked');
    expect(repo.mcpSettings('owner','/mcp/private').accessMode).toBe('full');
    expect(state[USERS_TABLE_NAME].byId.owner.integrationAccess.revision).toBe(1);
    expect(()=>repo.saveAccess('owner',request)).toThrow('integration.access.conflict');
    expect(state[USERS_TABLE_NAME].byId.other.integrationAccess).toBeUndefined();
    injector.destroy();
  });

  it('keeps one-time credentials out of settings and profile DTOs and enforces independent token scopes', () => {
    let state: any = {[USERS_TABLE_NAME]: {ids:['owner'], byId:{owner:{id:'owner',name:'Owner',images:[],activities:{}}}}};
    const db={read:()=>state,write:(change:any)=>{state=change(state);}};
    const injector=createEnvironmentInjector([{provide:LocalMemoryDb,useValue:db}],null as any);
    const repo=runInInjectionContext(injector,()=>new LocalIntegrationRepository());
    const key=repo.createToken('owner','API',30);
    repo.createToken('owner','API 2',30);repo.createToken('owner','API 3',30);
    expect(()=>repo.createToken('owner','Over limit',30)).toThrow('integration.token.limit.reached');
    const mcp=repo.createMcpClient('owner',{name:'MCP'});
    expect(repo.settings('owner','/api/integrations/v1').tokens).toHaveLength(3);
    expect(repo.mcpSettings('owner','/mcp/private').clients).toHaveLength(1);
    expect(JSON.stringify(repo.settings('owner','/api'))).not.toContain(key.value);
    const dto=LocalUsersMapper.toDto(state[USERS_TABLE_NAME].byId.owner);
    expect(dto).not.toHaveProperty('integrationTokens');expect(dto).not.toHaveProperty('integrationAccess');
    const users=runInInjectionContext(injector,()=>new LocalUsersRepository());
    users.upsertUser(LocalUsersMapper.toRecord({...dto,name:'Renamed'}));
    expect(state[USERS_TABLE_NAME].byId.owner.integrationTokens).toHaveLength(4);
    expect(state[USERS_TABLE_NAME].byId.owner.name).toBe('Renamed');
    expect(()=>repo.createToken('owner','Admin',30,true)).toThrow('admin.api.denied');
    repo.revokeToken('owner',mcp.client.token.id);expect(repo.mcpSettings('owner','/mcp/private').clients).toHaveLength(1);
    repo.revokeMcpClient('owner',mcp.client.token.id);repo.revokeToken('owner',key.token.id);
    expect(repo.mcpSettings('owner','/mcp/private').clients).toHaveLength(0);expect(repo.settings('owner','/api').tokens).toHaveLength(2);
    expect(()=>repo.createMcpClient('owner',{name:'Unsafe',redirectUri:'http://external.test/callback'})).toThrow('mcp.failed');
    injector.destroy();
  });

});

describe('Local integration access validation', () => {
  function setup(admin = false) {
    const owner: UserRecord = { ...new UserDto(), id: 'owner', admin };
    let state = { users: { ids: ['owner'], byId: { owner } } };
    const db = {
      read: () => state,
      write: (change: (snapshot: typeof state) => typeof state) => { state = change(state); }
    };
    TestBed.configureTestingModule({ providers: [{ provide: LocalMemoryDb, useValue: db }] });
    return { repo: TestBed.inject(LocalIntegrationRepository), owner: () => state.users.byId.owner };
  }

  afterEach(() => TestBed.resetTestingModule());

  it('refuses to issue a token if its owner disappeared from the writable snapshot', () => {
    const owner: UserRecord = { ...new UserDto(), id: 'owner' };
    const cleared = { users: { ids: [], byId: {} } };
    const db = {
      read: () => ({ users: { ids: ['owner'], byId: { owner } } }),
      write: (apply: (snapshot: typeof cleared) => unknown) => apply(cleared)
    };
    TestBed.configureTestingModule({ providers: [{ provide: LocalMemoryDb, useValue: db }] });
    const repo = TestBed.inject(LocalIntegrationRepository);
    expect(() => repo.createToken('owner', 'Editor', 30)).toThrow('integration.user.missing');
    expect(cleared.users.byId).toEqual({});
    expect(owner.integrationTokens).toBeUndefined();
  });

  it('rejects invalid client batches atomically and allows a corrected draft at the same revision', () => {
    const { repo } = setup();
    expect(() => repo.settings('missing', '/api')).toThrow('integration.user.missing');
    expect(() => repo.createToken('owner', '  ', 30)).toThrow('integration.token.name.required');
    for (const name of ['', 'a'.repeat(81)]) {
      expect(() => repo.createMcpClient('owner', { name })).toThrow('mcp.failed');
    }
    const { id } = repo.createToken('owner', 'Editor', 30).token;
    const client = { id, accessMode: 'read' as const };
    const draft = { accessRevision: 0, mcpAccess: 'read' as const, clients: [client] };
    for (const invalid of [
      { accessRevision: -1 }, { accessRevision: 0.5 }, { clients: [{ ...client, id: '' }] },
      { clients: [client, client] }, { clients: Array.from({ length: 7 }, () => client) }
    ]) {
      expect(() => repo.saveAccess('owner', { ...draft, ...invalid })).toThrow('integration.access.invalid');
      expect(repo.settings('owner', '/api')).toMatchObject({
        accessRevision: 0, tokens: [{ id, accessMode: 'write' }]
      });
      expect(repo.mcpSettings('owner', '/mcp').accessMode).toBe('blocked');
    }
    repo.saveAccess('owner', draft);
    expect(repo.settings('owner', '/api')).toMatchObject({ accessRevision: 1, tokens: [client] });
  });

  it('keeps legacy unscoped tokens in member access and restores manual MCP clients without a redirect', () => {
    const { repo, owner } = setup(true);
    const member = repo.createToken('owner', 'Member', 30).token;
    delete owner().integrationTokens![0].scope;
    const admin = repo.createToken('owner', 'Admin', 30, true).token;
    const mcp = repo.createMcpClient('owner', { name: 'Calendar' }).client;
    delete owner().integrationTokens!.find(token => token.id === mcp.clientId)!.redirectUri;
    repo.revokeToken('owner', member.id, true);
    expect(repo.settings('owner', '/api', true).tokens.map(token => token.id)).toEqual([admin.id]);
    expect(repo.settings('owner', '/api').tokens.map(token => token.id)).toEqual([member.id]);
    repo.revokeToken('owner', member.id);
    expect(repo.settings('owner', '/api').tokens).toEqual([]);
    expect(repo.mcpSettings('owner', '/mcp').clients).toMatchObject([
      { clientId: mcp.clientId, redirectUri: '', manual: true }
    ]);
  });

  it('rejects admin access updates for members before changing any revision or MCP permissions', () => {
    const { repo } = setup();
    expect(() => repo.settings('owner', '/admin', true)).toThrow('admin.api.denied');
    expect(() => repo.revokeToken('owner', 'admin-token', true)).toThrow('admin.api.denied');
    expect(() => repo.saveAccess('owner', {
      accessRevision: 0, mcpAccess: 'full', clients: []
    }, true)).toThrow('admin.api.denied');
    expect(repo.settings('owner', '/api').accessRevision).toBe(0);
    expect(repo.mcpSettings('owner', '/mcp').accessMode).toBe('blocked');
  });
});
