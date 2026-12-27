import { createEnvironmentInjector, runInInjectionContext } from '@platform/runtime';
import { describe, expect, it, vi } from 'vitest';
import { LocalMemoryDb } from '../../../../common/app.db';
import { RouteDelayService } from '../../../../base/services/platform/route-delay.service';
import type { OperatorConfigurationSaveRequestDto } from '../../../../contracts/operator/operator.interface';
import type { OperatorDeploymentStateRecord } from '../../entity/operator/operator.entity';
import { LocalDeploymentConfigurationRepository } from '../../repositories/platform/deployment-configuration.repository';
import { SeedOperatorConfigurationRepository } from '../../../seed/repositories/operator/operator-configuration-seed.repository';
import { LocalOperatorDeploymentService } from './operator-deployment.service';

function setup() {
  let persisted: OperatorDeploymentStateRecord | null = null;
  const db = { whenReady: vi.fn().mockResolvedValue(undefined),
    readIndexedDbTableEntry: vi.fn(async () => structuredClone(persisted)),
    writeIndexedDbTableEntry: vi.fn(async (_key: string, value: OperatorDeploymentStateRecord) => { persisted = structuredClone(value); }) };
  const injector = createEnvironmentInjector([
    { provide: LocalMemoryDb, useValue: db },
    { provide: RouteDelayService, useValue: { waitForRouteDelay: vi.fn().mockResolvedValue(undefined) } },
    LocalDeploymentConfigurationRepository, SeedOperatorConfigurationRepository, LocalOperatorDeploymentService
  ], null as any);
  return { injector, db, repo: injector.get(LocalDeploymentConfigurationRepository),
    service: injector.get(LocalOperatorDeploymentService), seed: injector.get(SeedOperatorConfigurationRepository),
    persisted: () => persisted };
}
async function request(service: LocalOperatorDeploymentService): Promise<OperatorConfigurationSaveRequestDto> {
  const value = await service.loadConfiguration();
  return { adminEmails: value.adminEmails, privacyContact: value.privacyContact, socialLinks: value.socialLinks,
    branding: value.branding, integration: { publicBaseUrl: value.integration?.publicBaseUrl ?? '' },
    firebase: { ...value.firebase.publicConfiguration, measurementId: value.firebase.publicConfiguration.measurementId ?? '',
      vapidKey: value.firebase.publicConfiguration.vapidKey ?? '', authenticationCredential: '', messagingCredential: '' } };
}

describe('Local operator configuration persistence', () => {
  it('seeds once, preserves edited settings and reads the hydrated graph', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const draft = await request(f.service); draft.branding.productName = 'Another project';
      draft.adminEmails = ['ADMIN@Example.test', 'admin@example.test'];
      draft.integration = { publicBaseUrl: 'https://api.example.test/api/integrations/v1/' };
      await f.service.saveConfiguration(draft); await f.seed.seedDefaults();
      expect((await f.service.loadConfiguration()).adminEmails).toEqual(['admin@example.test']);
      expect((await f.repo.readPublicConfiguration()).productName).toBe('Another project');
      expect((await f.service.loadConfiguration()).integration?.publicBaseUrl).toBe('https://api.example.test/api/integrations/v1');
      expect(f.db.writeIndexedDbTableEntry).toHaveBeenCalledTimes(2);
      expect(f.db.readIndexedDbTableEntry).toHaveBeenCalledTimes(1);
      const reloaded = runInInjectionContext(f.injector, () => new LocalDeploymentConfigurationRepository());
      expect((await reloaded.readPublicConfiguration()).productName).toBe('Another project');
      expect(await reloaded.readPublicConfiguration()).not.toHaveProperty('adminEmails');
    } finally { f.injector.destroy(); }
  });

  it('retains only credential presence and invalidates verification on Firebase changes', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const draft = await request(f.service);
      draft.firebase = { ...draft.firebase, projectId: 'template-test', apiKey: 'public-key', authDomain: 'template-test.firebaseapp.com',
        messagingSenderId: '123', appId: '1:123:web:test', vapidKey: 'public-vapid', authenticationCredential: 'private-auth-sentinel', messagingCredential: 'private-push-sentinel' };
      const saved = await f.service.saveConfiguration(draft);
      expect(saved.firebase.authenticationCredentialConfigured).toBe(true);
      expect(saved.firebase.messagingCredentialConfigured).toBe(true);
      expect(saved.firebase.active).toBe(false); expect(saved.firebase.readyToActivate).toBe(false);
      expect(JSON.stringify(f.persisted())).not.toContain('private-auth-sentinel');
      expect(JSON.stringify(f.persisted())).not.toContain('private-push-sentinel');
      await expect(f.service.activateFirebase()).rejects.toThrow();
      const plain = await request(f.service); plain.branding.productName = 'Renamed project';
      expect((await f.service.saveConfiguration(plain)).firebase.publicConfiguration.revision).toBe(saved.firebase.publicConfiguration.revision);
      plain.firebase.apiKey = 'new-public-key';
      const changed = await f.service.saveConfiguration(plain);
      expect(changed.firebase.publicConfiguration.revision).toBe(saved.firebase.publicConfiguration.revision + 1);
      expect(changed.firebase.authenticationTestedAt).toBeNull(); expect(changed.firebase.messagingTestedAt).toBeNull();
    } finally { f.injector.destroy(); }
  });

  it('rejects partial privacy and unsafe API URLs without changing persisted settings', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults(); const before = structuredClone(f.persisted());
      const draft = await request(f.service); draft.privacyContact = { dataControllerName: 'Controller', privacyContactEmail: '' };
      await expect(f.service.saveConfiguration(draft)).rejects.toThrow('operator.configuration.privacy.contact.incomplete');
      draft.privacyContact = { dataControllerName: '', privacyContactEmail: '' }; draft.integration = { publicBaseUrl: 'http://public.example.test' };
      await expect(f.service.saveConfiguration(draft)).rejects.toThrow();
      expect(f.persisted()).toEqual(before);
    } finally { f.injector.destroy(); }
  });
  it('keeps local TLS state separate and never persists supplied private keys', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      expect((await f.service.loadTlsConfiguration()).enabled).toBe(false);
      const job = await f.service.saveTlsConfiguration({ enabled: true, mode: 'MANUAL', domain: ' APP.EXAMPLE.TEST ',
        contactEmail: '', autoRenew: false, certificate: 'local-certificate-sentinel', privateKey: 'local-private-key-sentinel' });
      expect(job.phase).toBe('COMPLETED');
      expect((await f.service.loadTlsConfiguration()).domain).toBe('app.example.test');
      expect(JSON.stringify(f.persisted())).not.toContain('local-private-key-sentinel');
      expect(JSON.stringify(f.persisted())).not.toContain('local-certificate-sentinel');
      const draft = await request(f.service); draft.branding.productName = 'Updated brand';
      await f.service.saveConfiguration(draft);
      expect((await f.service.loadTlsConfiguration()).certificateConfigured).toBe(true);
      const reloaded = runInInjectionContext(f.injector, () => new LocalDeploymentConfigurationRepository());
      expect((await reloaded.read())?.tlsConfiguration?.mode).toBe('MANUAL');
      expect(await reloaded.readPublicConfiguration()).not.toHaveProperty('tlsConfiguration');
    } finally { f.injector.destroy(); }
  });

  it('uses the saved Firebase revision and browser identity for activation and withdraws readiness after a stale probe', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const auth = { kind: 'FIREBASE_AUTHENTICATION' as const };
      expect((await f.service.testConfiguration(auth)).success).toBe(false);
      const draft = await request(f.service);
      Object.assign(draft.firebase, {
        projectId: 'example', apiKey: 'public', authDomain: 'app.example.test', appId: 'app-1',
        messagingSenderId: '123', vapidKey: 'vapid', authenticationCredential: 'test-auth', messagingCredential: 'test-messaging'
      });
      const { firebase } = await f.service.saveConfiguration(draft);
      const messaging = { kind: 'FIREBASE_MESSAGING' as const, browserAppId: ' app-1 ', browserReadinessToken: 'ready',
        browserConfigurationRevision: firebase.publicConfiguration.revision };
      expect(await f.service.testConfiguration(auth)).toMatchObject({
        success: true, firebase: { authenticationTestedAt: expect.any(String), readyToActivate: false }
      });
      for (const patch of [{ browserReadinessToken: ' ' }, { browserAppId: 'unrelated' }, { browserConfigurationRevision: -1 }]) {
        expect((await f.service.testConfiguration({ ...messaging, ...patch })).success).toBe(false);
      }
      await expect(f.service.activateFirebase()).rejects.toThrow('operator.configuration.firebase.activation.not.ready');
      expect(await f.service.testConfiguration(messaging)).toMatchObject({
        success: true, firebase: { messagingTestedAt: expect.any(String), readyToActivate: true }
      });
      const active = await f.service.activateFirebase();
      expect(active.firebase).toMatchObject({ active: true, activatedAt: expect.any(String) });
      expect(f.persisted()?.configuration.firebase).toEqual(active.firebase);
      expect(await f.service.testConfiguration({ ...messaging, browserConfigurationRevision: -1 })).toMatchObject({
        success: false, firebase: { active: false, activatedAt: null, readyToActivate: false, messagingTestedAt: null }
      });
    } finally { f.injector.destroy(); }
  });

  it('distinguishes testing a domain or a certificate from actually applying TLS changes', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const configuration = { domain: 'app.example.test', mode: 'MANUAL' as const, enabled: true,
        autoRenew: false, certificate: '', privateKey: '', contactEmail: '' };
      const before = f.persisted();
      await expect(f.service.testTlsConfiguration({ kind: 'DOMAIN', configuration: { ...configuration, domain: ' ' } }))
        .rejects.toThrow('operator.configuration.tls.domain.invalid');
      expect(await f.service.testTlsConfiguration({ kind: 'DOMAIN', configuration })).toMatchObject({
        phase: 'COMPLETED', percent: 100, configuration: null, message: 'operator.configuration.tls.test.domain.success'
      });
      await expect(f.service.testTlsConfiguration({ kind: 'CERTIFICATE', configuration }))
        .rejects.toThrow('operator.configuration.tls.certificate.required');
      const automatic = { ...configuration, mode: 'AUTOMATIC' as const, autoRenew: true, contactEmail: 'info@example.test' };
      const manual = { ...configuration, certificate: 'sample cert', privateKey: 'sample key' };
      for (const options of [automatic, manual]) {
        expect(await f.service.testTlsConfiguration({ kind: 'CERTIFICATE', configuration: options })).toMatchObject({
          phase: 'COMPLETED', message: 'operator.configuration.tls.test.certificate.success'
        });
      }
      expect(f.persisted()).toEqual(before);
      await f.service.saveTlsConfiguration(manual);
      expect((await f.service.testTlsConfiguration({ kind: 'CERTIFICATE', configuration })).phase).toBe('COMPLETED');
      expect((await f.service.saveTlsConfiguration(configuration)).configuration?.certificateConfigured).toBe(true);
      const enabled = await f.service.saveTlsConfiguration(automatic);
      expect(enabled.configuration).toMatchObject({ certificateConfigured: true, autoRenew: true });
      const disabled = await f.service.saveTlsConfiguration({ ...automatic, enabled: false });
      expect(disabled.configuration?.certificateExpiresAt).toBe(enabled.configuration?.certificateExpiresAt);
      expect(disabled.configuration?.certificateIssuer).toBe(enabled.configuration?.certificateIssuer);
    } finally { f.injector.destroy(); }
  });

  it('rejects invalid administrator, social, and branding settings before replacing the current deployment', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const current = f.persisted();
      const draft = await request(f.service);
      const invalid = { provider: 'invalid name', label: 'Site', icon: null, handle: null, url: 'https://example.test' };
      await expect(f.service.saveConfiguration({ ...draft, adminEmails: ['invalid'] }))
        .rejects.toThrow('operator.configuration.admin.email.invalid');
      await expect(f.service.saveConfiguration({ ...draft, socialLinks: [invalid] }))
        .rejects.toThrow('operator.configuration.social.link.invalid');
      await expect(f.service.saveConfiguration({ ...draft, branding: { ...draft.branding, productName: '  ' } }))
        .rejects.toThrow('operator.configuration.branding.label.required');
      for (const index of [-2, 1.1, 2]) {
        await expect(f.service.saveConfiguration({ ...draft, branding: {
          ...draft.branding, productName: 'A🌍', logoCharacterIndex: index
        } })).rejects.toThrow('operator.configuration.branding.logo.character.index.invalid');
      }
      expect(f.persisted()).toEqual(current);
      delete draft.integration;
      const updated = await f.service.saveConfiguration(draft);
      expect(updated.integration).toEqual(current?.configuration.integration);
    } finally { f.injector.destroy(); }
  });

  it('refuses to roll over a deployment revision when an operator changes credentials', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const current = (await f.repo.read())!;
      current.configuration.firebase.publicConfiguration.revision = Number.MAX_SAFE_INTEGER;
      await f.repo.write(current);
      const draft = await request(f.service);
      draft.firebase.messagingCredential = 'replacement';
      await expect(f.service.saveConfiguration(draft)).rejects.toThrow('operator.request.failed');
      expect(f.persisted()?.configuration.firebase.publicConfiguration.revision).toBe(Number.MAX_SAFE_INTEGER);
    } finally { f.injector.destroy(); }
  });

  it('requires an initialized workspace and a deployment update before applying changes', async () => {
    const f = setup();
    try {
      await expect(f.service.loadConfiguration()).rejects.toThrow('operator.workspace.error.unavailable');
      await f.seed.seedDefaults();
      const current = (await f.repo.read())!;
      delete current.deploymentUpdate;
      await f.repo.write(current);
      await expect(f.service.loadDeploymentUpdate()).rejects.toThrow('operator.workspace.error.unavailable');
      await expect(f.service.rollbackDeploymentUpdate()).rejects.toThrow('operator.update.error.rollback.unavailable');
    } finally { f.injector.destroy(); }
  });

  it('records failed installation progress and keeps the original error if writing the failure also fails', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const reason = new Error('Storage limit reached');
      const progress = vi.fn();
      f.db.writeIndexedDbTableEntry.mockRejectedValueOnce(reason);
      await expect(f.service.applyDeploymentUpdate(progress)).rejects.toBe(reason);
      expect(f.persisted()?.deploymentUpdate?.progress).toMatchObject({ phase: 'FAILED', message: reason.message });
      expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'FAILED', message: reason.message }));
      f.db.writeIndexedDbTableEntry.mockRejectedValueOnce('offline').mockRejectedValueOnce(new Error('Still offline'));
      await expect(f.service.applyDeploymentUpdate(progress)).rejects.toBe('offline');
      expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'FAILED', message: 'operator.update.error.failed' }));
    } finally { f.injector.destroy(); }
  });

  it('retains the configured public URL when older clients save only brand and Firebase settings', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const original = await request(f.service);
      const publicBaseUrl = 'https://api.example.test/api/integrations/v1';
      await f.service.saveConfiguration({ ...original, integration: { publicBaseUrl } });
      const legacy = await request(f.service);
      delete legacy.integration;
      legacy.branding = { ...legacy.branding, productName: 'Rebranded', logoCharacterIndex: null };
      const saved = await f.service.saveConfiguration(legacy);
      expect(saved.branding).toMatchObject({ productName: 'Rebranded', logoCharacterIndex: 0 });
      expect((await f.service.loadConfiguration()).integration?.publicBaseUrl).toBe(publicBaseUrl);
    } finally { f.injector.destroy(); }
  });

  it('advances the public revision for each credentials-only rotation without storing either value', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const initial = await f.service.loadConfiguration();
      let revision = initial.firebase.publicConfiguration.revision;
      for (const field of ['authenticationCredential', 'messagingCredential'] as const) {
        const draft = await request(f.service);
        draft.firebase[field] = 'replacement-' + field;
        const saved = await f.service.saveConfiguration(draft);
        revision += 1;
        expect(saved.firebase.publicConfiguration).toEqual({ ...initial.firebase.publicConfiguration, revision });
        expect(saved.firebase).toMatchObject({
          active: false, readyToActivate: false, authenticationTestedAt: null, messagingTestedAt: null
        });
        expect(JSON.stringify(f.persisted())).not.toContain('replacement-');
      }
      expect((await f.service.loadConfiguration()).firebase).toMatchObject({
        authenticationCredentialConfigured: true, messagingCredentialConfigured: true
      });
    } finally { f.injector.destroy(); }
  });

  it('does not invent certificate details on a never-configured deployment when TLS stays disabled', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const result = await f.service.saveTlsConfiguration({
        enabled: false, mode: 'AUTOMATIC', domain: '', contactEmail: '', autoRenew: false, certificate: '', privateKey: ''
      });
      expect(result.configuration).toMatchObject({
        enabled: false, certificateConfigured: false, certificateIssuer: null, certificateExpiresAt: null
      });
    } finally { f.injector.destroy(); }
  });

  it('normalizes omitted Firebase fields on the wire and keeps repeated empty saves idempotent', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const draft = await request(f.service);
      delete draft.integration;
      const partial: OperatorConfigurationSaveRequestDto = JSON.parse(JSON.stringify({
        ...draft, branding: { productName: 'Local demo', logoCharacterIndex: 0 }, firebase: {}
      }));
      const saved = await f.service.saveConfiguration(partial);
      expect(saved.branding).toMatchObject({ productName: 'Local demo', logoUrl: '' });
      expect(saved.firebase.publicConfiguration).toMatchObject({
        projectId: '', apiKey: '', appId: '', authDomain: '', storageBucket: '',
        messagingSenderId: '', measurementId: null, vapidKey: null
      });
      const again = await f.service.saveConfiguration(partial);
      expect(again.firebase).toEqual(saved.firebase);
      expect(again.integration).toEqual(saved.integration);
      const invalid = JSON.parse(JSON.stringify({ ...partial, branding: {} }));
      await expect(f.service.saveConfiguration(invalid)).rejects.toThrow('operator.configuration.branding.label.required');
      expect((await f.service.loadConfiguration()).branding).toEqual(again.branding);
    } finally { f.injector.destroy(); }
  });

  it('keeps the integration URL unset when both the deployment and its client predate the setting', async () => {
    const f = setup();
    try {
      await f.seed.seedDefaults();
      const state = (await f.repo.read())!;
      delete state.configuration.integration;
      await f.repo.write(state);
      const legacy = await request(f.service);
      delete legacy.integration;
      await f.service.saveConfiguration(legacy);
      expect((await f.service.loadConfiguration()).integration?.publicBaseUrl).toBeNull();
    } finally { f.injector.destroy(); }
  });
});
