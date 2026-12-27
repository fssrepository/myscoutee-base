import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { environment } from '../../../../../../environments/environment';
import { operatorDraft } from '../../../../ui/context/stores/operator/operator-settings';
import { DEFAULT_DEPLOYMENT_CONFIGURATION } from '../../../contracts/platform/deployment-configuration.interface';
import { SeedOperatorConfigurationBuilder } from '../../../local/seed/builders/operator/operator-configuration-seed.builder';
import type { OperatorDeploymentStateRecord } from '../../../local/source/entity/operator/operator.entity';
import { LocalDeploymentConfigurationRepository } from '../../../local/source/repositories/platform/deployment-configuration.repository';
import { LocalRoleNotificationsService } from '../../../local/source/services/notifications/role-notifications.service';
import { SessionService } from '../accounts/session.service';
import { OperatorEmailService } from '../email/operator-email.service';
import { RouteDelayService } from '../platform/route-delay.service';
import { OperatorConfigurationService } from './operator-configuration.service';
import { OperatorUpdateService } from './operator-update.service';

describe('Operator transport selection', () => {
  const original = environment.activitiesDataSource;
  const get = vi.fn(), put = vi.fn(), publish = vi.fn();
  let state: OperatorDeploymentStateRecord;

  beforeEach(() => {
    vi.clearAllMocks();
    environment.activitiesDataSource = 'local';
    state = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION);
    TestBed.configureTestingModule({ providers: [
      { provide: SessionService, useValue: { currentSession: () => ({ kind: 'demo', userId: 'operator' }) } },
      { provide: HttpClient, useValue: { get, put } },
      { provide: RouteDelayService, useValue: {
        waitForRouteDelay: vi.fn().mockResolvedValue(undefined), waitForDelay: vi.fn().mockResolvedValue(undefined)
      } },
      { provide: LocalDeploymentConfigurationRepository, useValue: {
        read: async () => structuredClone(state),
        write: async (record: OperatorDeploymentStateRecord) => { state = structuredClone(record); }
      } },
      { provide: LocalRoleNotificationsService, useValue: { publish } }
    ] });
  });

  afterEach(() => {
    environment.activitiesDataSource = original;
    TestBed.resetTestingModule();
  });

  it('saves demo branding, respects unavailable Firebase credentials and tests TLS without applying it', async () => {
    const configuration = TestBed.inject(OperatorConfigurationService);
    const draft = operatorDraft(await configuration.loadConfiguration());
    draft.branding.productName = 'Workshop';
    draft.branding.logoCharacterIndex = null;
    await configuration.saveConfiguration(draft);
    expect((await configuration.loadConfiguration()).branding.productName).toBe('Workshop');
    expect(await configuration.testConfiguration({ kind: 'FIREBASE_AUTHENTICATION' })).toMatchObject({
      success: false, kind: 'FIREBASE_AUTHENTICATION'
    });
    await expect(configuration.activateFirebase()).rejects.toThrow('operator.configuration.firebase.activation.not.ready');
    const tls = {
      enabled: true, mode: 'AUTOMATIC' as const, domain: 'Demo.Example.test', contactEmail: 'owner@example.test',
      autoRenew: true, certificate: '', privateKey: ''
    };
    expect(await configuration.testTlsConfiguration({ kind: 'DOMAIN', configuration: tls }))
      .toMatchObject({ phase: 'COMPLETED', configuration: null });
    expect((await configuration.loadTlsConfiguration()).enabled).toBe(false);
    expect(await configuration.saveTlsConfiguration(tls)).toMatchObject({ phase: 'COMPLETED', percent: 100 });
    expect(await configuration.loadTlsConfiguration()).toMatchObject({
      enabled: true, domain: 'demo.example.test', certificateConfigured: true
    });
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('publishes the local release, forwards installation progress and keeps rollback unavailable in demo', async () => {
    state.deploymentUpdate = {
      ...SeedOperatorConfigurationBuilder.updateDefaults(), currentVersion: '1.0', availableVersion: '1.1', updateAvailable: true
    };
    const updates = TestBed.inject(OperatorUpdateService);
    expect(await updates.loadDeploymentUpdate()).toMatchObject({ updateAvailable: true, availableVersion: '1.1' });
    expect(publish).toHaveBeenCalledExactlyOnceWith('release-available', '1.1', { releaseVersion: '1.1' });
    const onProgress = vi.fn();
    const installed = await updates.applyDeploymentUpdate(onProgress);
    expect(installed).toMatchObject({ currentVersion: '1.1', updateAvailable: false });
    expect(onProgress.mock.calls[0][0].phase).toBe('CHECKING');
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'COMPLETED', percent: 100 }));
    await expect(updates.rollbackDeploymentUpdate()).rejects.toThrow('operator.update.error.rollback.unavailable');
    expect(await updates.loadDeploymentUpdate()).toEqual(installed);
    expect(publish).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });

  it('never sends email credentials to a local deployment and rechecks the adapter on each operation', async () => {
    const email = TestBed.inject(OperatorEmailService);
    const draft = {
      expectedRevision: 3, enabled: true, providerId: 'smtp', fromEmail: 'hello@example.test',
      fromName: 'Demo', credential: 'write-only', clearCredential: false
    };
    expect(await email.load()).toMatchObject({ enabled: false, credentialConfigured: false });
    await expect(email.save(draft)).rejects.toThrow('operator.email.backendRequired');
    expect(put).not.toHaveBeenCalled();
    environment.activitiesDataSource = 'http';
    const url = environment.apiBaseUrl + '/operator/email-configuration';
    get.mockReturnValueOnce(of({ revision: 3, enabled: false }));
    put.mockReturnValueOnce(of({ revision: 4, enabled: true, credentialConfigured: true }));
    expect(await email.load()).toMatchObject({ revision: 3 });
    expect(await email.save(draft)).toMatchObject({ revision: 4, enabled: true });
    expect(get).toHaveBeenCalledExactlyOnceWith(url);
    expect(put).toHaveBeenCalledExactlyOnceWith(url, draft);
    environment.activitiesDataSource = 'local';
    expect(await email.load()).toMatchObject({ enabled: false, credentialConfigured: false });
    expect(get).toHaveBeenCalledOnce();
  });
});
