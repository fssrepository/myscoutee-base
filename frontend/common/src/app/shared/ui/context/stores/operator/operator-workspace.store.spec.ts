import type { AppMenuItem } from '@fssrepository/myscoutee-components';
import { OperatorConfigurationControls, type OperatorPopupActionContext } from '../../../../../operator/components/operator-configuration-controls';
import { I18nService } from '../../../../core/base/services/localization/i18n.service';
import {OperatorUpdateService} from '../../../../core/base/services/operator/operator-update.service';
import {PwaService} from '../../../../core/base/services/platform/pwa.service';
import type {OperatorDeploymentUpdateDto} from '../../../../core/contracts/operator/operator-update.interface';
import {signal} from '@platform/runtime';
import {TestBed} from '@platform/testing';
import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
import {OperatorConfigurationService} from '../../../../core/base/services/operator/operator-configuration.service';
import {DeploymentConfigurationService} from '../../../../core/base/services/platform/deployment-configuration.service';
import {FirebaseAppService} from '../../../../core/base/services/accounts/firebase-app.service';
import {FirebaseMessagingService} from '../../../../core/base/services/notifications/firebase-messaging.service';
import {SessionService, type AppSession} from '../../../../core/base/services/accounts/session.service';
import type {OperatorConfigurationDto,OperatorConfigurationTestResultDto} from '../../../../core/contracts/operator/operator.interface';
import {operatorDraft, operatorMessageFromError} from './operator-settings';
import {OperatorWorkspaceStore} from './operator-workspace.store';
import {UserProfileStore} from '../profile/user-profile.store';
class ConfigurationControls extends OperatorConfigurationControls<OperatorWorkspaceStore> {
  readonly workspace = TestBed.inject(OperatorWorkspaceStore);

  select(item: AppMenuItem<string, OperatorPopupActionContext>) {
    return this.onAction({ id: item.id, context: item.context, item, sourceEvent: new Event('click') });
  }
}

describe('Selected operator configuration workspace',()=>{
 const session = signal<AppSession | null>(null);
 const activeUserProfile = signal<{ id: string } | null>(null);
 const loadDeploymentUpdate=vi.fn(),applyDeploymentUpdate=vi.fn(),rollbackDeploymentUpdate=vi.fn(),reloadAfterDeploymentChange=vi.fn();
 const loadConfiguration=vi.fn(), activateFirebase=vi.fn();
 const loadTlsConfiguration=vi.fn(),saveTlsConfiguration=vi.fn(),testTlsConfiguration=vi.fn();
 const saveConfiguration=vi.fn();
 const testConfiguration=vi.fn();
 const refreshFirebaseApp=vi.fn();
 const applyPrivacyContact=vi.fn();
 const createBrowserReadinessLease=vi.fn();
 const releaseBrowserReadinessLease=vi.fn();
 beforeEach(()=>{
  loadDeploymentUpdate.mockReset();applyDeploymentUpdate.mockReset();rollbackDeploymentUpdate.mockReset();reloadAfterDeploymentChange.mockReset().mockResolvedValue(undefined);
  loadConfiguration.mockReset();activateFirebase.mockReset();
  loadTlsConfiguration.mockReset().mockResolvedValue({capability:'AVAILABLE',unavailableReason:null,enabled:false,mode:'AUTOMATIC',domain:'',contactEmail:'',autoRenew:true,certificateConfigured:false,certificateIssuer:null,certificateExpiresAt:null,updatedAt:null});
  saveTlsConfiguration.mockReset();testTlsConfiguration.mockReset();
  saveConfiguration.mockReset();
  testConfiguration.mockReset();
  refreshFirebaseApp.mockReset();
  applyPrivacyContact.mockReset();
  createBrowserReadinessLease.mockReset();
  releaseBrowserReadinessLease.mockReset();
  refreshFirebaseApp.mockResolvedValue(null);releaseBrowserReadinessLease.mockResolvedValue(undefined);
  session.set({kind:'demo',userId:'operator-fixture'});
  activeUserProfile.set({ id: 'operator-fixture' });
  TestBed.configureTestingModule({providers:[OperatorWorkspaceStore,
   {provide:OperatorUpdateService,useValue:{loadDeploymentUpdate,applyDeploymentUpdate,rollbackDeploymentUpdate}},
   {provide:PwaService,useValue:{reloadAfterDeploymentChange}},
   {provide:I18nService,useValue:{revision:signal(1),translate:(key:string) => key}},
   {provide:OperatorConfigurationService,useValue:{activateFirebase,loadConfiguration,saveConfiguration,testConfiguration,loadTlsConfiguration,saveTlsConfiguration,testTlsConfiguration}},
   {provide:DeploymentConfigurationService,useValue:{applyBranding:vi.fn(),applySocialLinks:vi.fn(),applyPrivacyContact}},
   {provide:FirebaseAppService,useValue:{refreshFirebaseApp}},
   {provide:FirebaseMessagingService,useValue:{createBrowserReadinessLease}},
   {provide:SessionService,useValue:{session,currentSession:()=>session()}},
   {provide:UserProfileStore,useValue:{activeUserProfile}}
  ]});
 });
 afterEach(()=>{TestBed.resetTestingModule();vi.useRealTimers();});

 it.each(['apply-update', 'rollback-update'] as const)(
   'does not publish late %s progress, results or reloads in a replacement operator session', async action => {
    const store = TestBed.inject(OperatorWorkspaceStore);
    const previous = deploymentUpdate('1.2.0'), current = deploymentUpdate('1.3.0');
    loadDeploymentUpdate.mockResolvedValueOnce(previous).mockResolvedValueOnce(current);
    TestBed.tick();
    await store.loadDeploymentUpdate();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const operation = action === 'apply-update' ? applyDeploymentUpdate : rollbackDeploymentUpdate;
    const snapshots: (OperatorDeploymentUpdateDto | null)[] = [];
    operation.mockImplementationOnce(async onProgress => {
      await pending;
      onProgress({ ...previous.progress, phase: 'INSTALLING', percent: 84 });
      snapshots.push(store.deploymentUpdate());
      return { ...previous, progress: { ...previous.progress, phase: 'COMPLETED', percent: 100 } };
    });
    const old = store.runUpdateAction(action);
    expect(store.busyAction()).toBe(action);
    session.set({ kind: 'demo', userId: 'other-operator' });
    TestBed.tick();
    await store.loadDeploymentUpdate();
    expect(store.deploymentUpdate()).toEqual(current);
    finish();
    await old;
    expect.soft(snapshots).toEqual([current]);
    expect.soft(store.deploymentUpdate()).toEqual(current);
    expect(reloadAfterDeploymentChange).not.toHaveBeenCalled();
   }
 );
 it('resets credentials, deployment data and pending feedback on logout while retaining them for the same operator', async () => {
    vi.useFakeTimers();
    const store = TestBed.inject(OperatorWorkspaceStore);
    TestBed.tick();
    const initial = operatorConfiguration();
    loadConfiguration.mockResolvedValue(initial);
    loadDeploymentUpdate.mockResolvedValue(deploymentUpdate('2.0'));
    testConfiguration.mockResolvedValue({
      kind: 'FIREBASE_AUTHENTICATION', success: true, message: 'Success',
      testedAt: '2026-07-28T18:00:00.000Z', firebase: null
    });
    await store.loadConfiguration();
    await store.runUpdateAction('refresh-update');
    store.setConfigurationAdminEmailsInput('owner@example.test');
    store.setConfigurationFirebase({ messagingCredential: 'pending' });
    store.setConfigurationMessagingDestinationToken('phone');
    store.setTlsConfiguration({ mode: 'MANUAL', certificate: 'pending', privateKey: 'pending' });
    await store.testConfiguration('FIREBASE_AUTHENTICATION');
    session.set({ kind: 'demo', userId: 'operator-fixture', sessionId: 'refreshed' });
    TestBed.tick();
    expect(store.configurationDraft()?.firebase.messagingCredential).toBe('pending');
    expect(store.configurationMessagingDestinationToken()).toBe('phone');
    expect(store.tlsConfigurationDraft()?.certificate).toBe('pending');
    expect(store.configurationAuthenticationFeedback()).toBe('success');
    expect(store.deploymentUpdate()?.availableVersion).toBe('2.0');
    session.set(null);
    TestBed.tick();
    expect(store.configuration()).toBeNull();
    expect(store.configurationDraft()).toBeNull();
    expect(store.configurationAdminEmailsInput()).toBe('');
    expect(store.configurationAuthenticationTest()).toBeNull();
    expect(store.configurationAuthenticationFeedback()).toBeNull();
    expect(store.configurationMessagingDestinationToken()).toBe('');
    expect(store.tlsConfiguration()).toBeNull();
    expect(store.tlsConfigurationDraft()).toBeNull();
    expect(store.deploymentUpdate()).toBeNull();
    expect(store.feedbackAction()).toBeNull();
    expect(store.busyAction()).toBeNull();
  });

 it('uses the hydrated profile to own uploads and falls back to the demo identity only while it is active', () => {
    const store = TestBed.inject(OperatorWorkspaceStore);
    activeUserProfile.set(null);
    expect(store.configurationUploadOwnerId()).toBe('operator-fixture');
    activeUserProfile.set({ id: ' hydrated-owner ' });
    expect(store.configurationUploadOwnerId()).toBe('hydrated-owner');
    session.set(null);
    activeUserProfile.set(null);
    expect(store.configurationUploadOwnerId()).toBe('operator-branding');
  });

 it.each(['success', 'failure'] as const)('ignores a delayed configuration %s after the active operator changes', async result => {
    const store = TestBed.inject(OperatorWorkspaceStore);
    TestBed.tick();
    let finish!: () => void;
    loadConfiguration.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => result === 'success' ? resolve(operatorConfiguration()) : reject(new Error('Old operator error'));
    }));
    const pending = store.loadConfiguration();
    expect(store.busyAction()).toBe('load-configuration');
    session.set({ kind: 'demo', userId: 'replacement' });
    TestBed.tick();
    const current = { ...operatorConfiguration(), adminEmails: ['current@example.test'] };
    loadConfiguration.mockResolvedValueOnce(current);
    await store.loadConfiguration();
    finish();
    expect(await pending).toBeNull();
    expect(store.error()).toBe('');
    expect(store.configuration()).toEqual(current);
    expect(store.configurationAdminEmailsInput()).toBe('current@example.test');
    expect(applyPrivacyContact).toHaveBeenCalledOnce();
  });

 it('does not replace a new operator’s pending deployment lookup when the old response arrives', async () => {
    const store = TestBed.inject(OperatorWorkspaceStore);
    TestBed.tick();
    let finishOld!: () => void, finishCurrent!: () => void;
    const current = deploymentUpdate('2.0');
    loadDeploymentUpdate.mockImplementationOnce(() => new Promise(resolve => {
      finishOld = () => resolve(deploymentUpdate('1.5'));
    })).mockImplementationOnce(() => new Promise(resolve => {
      finishCurrent = () => resolve(current);
    }));
    const old = store.loadDeploymentUpdate();
    session.set({ kind: 'demo', userId: 'next-operator' });
    TestBed.tick();
    const next = store.loadDeploymentUpdate();
    finishOld();
    expect(await old).toBeNull();
    expect(store.deploymentUpdate()).toBeNull();
    expect(store.busyAction()).toBe('load-update');
    const duplicate = store.preloadDeploymentUpdate();
    expect(loadDeploymentUpdate).toHaveBeenCalledTimes(2);
    finishCurrent();
    expect(await Promise.all([next, duplicate])).toEqual([current, current]);
    expect(store.deploymentUpdate()).toEqual(current);
  });

 it('does not recreate edited drafts from late form events when no configuration has loaded', () => {
    const store = TestBed.inject(OperatorWorkspaceStore);
    expect(store.configurationSocialLinksReady()).toBe(true);
    store.setConfigurationBranding({ productName: 'Name' });
    store.setConfigurationPrivacyContact({ dataControllerName: 'Owner' });
    store.setConfigurationIntegration({ publicBaseUrl: 'https://app.example.test/' });
    store.setConfigurationFirebase({ projectId: 'project' });
    store.setConfigurationAdminEmailsInput('owner@example.test');
    store.setTlsConfiguration({ mode: 'AUTOMATIC' });
    expect(store.configurationDraft()).toBeNull();
    expect(store.tlsConfigurationDraft()).toBeNull();
    expect(saveConfiguration).not.toHaveBeenCalled();
    expect(saveTlsConfiguration).not.toHaveBeenCalled();
  });

 it('briefly exposes independent shared action feedback for Firebase tests', async () => {
    vi.useFakeTimers();
    testConfiguration.mockResolvedValue({
      kind: 'FIREBASE_AUTHENTICATION',
      success: true,
      message: 'operator.configuration.test.success',
      testedAt: '2026-07-28T18:00:00.000Z',
      firebase: null
    });
    const store = TestBed.inject(OperatorWorkspaceStore);

    await store.testConfiguration('FIREBASE_AUTHENTICATION');

    expect(store.configurationAuthenticationFeedback()).toBe('success');
    expect(store.configurationMessagingFeedback()).toBeNull();
    expect(store.configurationAuthenticationTest()?.success).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);

    expect(store.configurationAuthenticationFeedback()).toBeNull();
  });
it('drops an in-flight Firebase result after the configuration popup ends', async () => {
    let resolveTest!: (
      value: OperatorConfigurationTestResultDto
    ) => void;
    testConfiguration.mockImplementation(() =>
      new Promise<OperatorConfigurationTestResultDto>(resolve => {
        resolveTest = resolve;
      })
    );
    const store = TestBed.inject(OperatorWorkspaceStore);

    const pending = store.testConfiguration(
      'FIREBASE_AUTHENTICATION'
    );
    expect(store.busyAction()).toBe('test-authentication');

    store.clearConfigurationCredentialDrafts();
    resolveTest({
      kind: 'FIREBASE_AUTHENTICATION',
      success: true,
      message: 'operator.configuration.test.success',
      testedAt: '2026-07-28T18:00:00.000Z',
      firebase: null
    });

    await expect(pending).resolves.toBeNull();
    expect(store.busyAction()).toBeNull();
    expect(store.configurationAuthenticationTest()).toBeNull();
    expect(store.configurationAuthenticationFeedback()).toBeNull();
    expect(refreshFirebaseApp).toHaveBeenCalledOnce();
  });
it('releases browser readiness without testing after the popup ends', async () => {
    const configured = operatorConfiguration();
    configured.firebase = {
      ...configured.firebase,
      projectId: 'community-project',
      messagingCredentialConfigured: true,
      publicConfiguration: {
        revision: 9,
        apiKey: 'browser-api-key',
        authDomain: 'community-project.firebaseapp.com',
        projectId: 'community-project',
        storageBucket: '',
        messagingSenderId: '123456789',
        appId: '1:123456789:web:operator',
        measurementId: null,
        vapidKey: 'public-vapid-key'
      }
    };
    loadConfiguration.mockResolvedValue(configured);
    let resolveLease!: (
      value: {
        proof: {
          token: string;
          configurationRevision: number;
          appId: string;
        };
        release: () => Promise<void>;
      }
    ) => void;
    createBrowserReadinessLease.mockImplementation(() =>
      new Promise(resolve => {
        resolveLease = resolve;
      })
    );
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadConfiguration();

    const pending = store.testConfiguration('FIREBASE_MESSAGING');
    store.clearConfigurationCredentialDrafts();
    resolveLease({
      proof: {
        token: 'browser-generated-token',
        configurationRevision: 9,
        appId: '1:123456789:web:operator'
      },
      release: releaseBrowserReadinessLease
    });

    await expect(pending).resolves.toBeNull();
    expect(releaseBrowserReadinessLease).toHaveBeenCalledOnce();
    expect(testConfiguration).not.toHaveBeenCalled();
  });
it('sends current browser readiness proof and releases its isolated token', async () => {
    const configured = operatorConfiguration();
    configured.firebase = {
      ...configured.firebase,
      projectId: 'community-project',
      messagingCredentialConfigured: true,
      publicConfiguration: {
        revision: 7,
        apiKey: 'browser-api-key',
        authDomain: 'community-project.firebaseapp.com',
        projectId: 'community-project',
        storageBucket: 'community-project.firebasestorage.app',
        messagingSenderId: '123456789',
        appId: '1:123456789:web:operator',
        measurementId: null,
        vapidKey: 'public-vapid-key'
      }
    };
    loadConfiguration.mockResolvedValue(configured);
    createBrowserReadinessLease.mockResolvedValue({
      proof: {
        token: 'browser-generated-token',
        configurationRevision: 7,
        appId: '1:123456789:web:operator'
      },
      release: releaseBrowserReadinessLease
    });
    testConfiguration.mockResolvedValue({
      kind: 'FIREBASE_MESSAGING',
      success: true,
      message: 'Firebase messaging test succeeded.',
      testedAt: '2026-07-28T18:05:00.000Z',
      firebase: null
    });
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadConfiguration();

    store.setConfigurationMessagingDestinationToken(' registration-token ');
    await store.testConfiguration('FIREBASE_MESSAGING');

    expect(testConfiguration).toHaveBeenCalledWith({
      kind: 'FIREBASE_MESSAGING',
      destinationToken: 'registration-token',
      browserReadinessToken: 'browser-generated-token',
      browserConfigurationRevision: 7,
      browserAppId: '1:123456789:web:operator'
    });
    expect(releaseBrowserReadinessLease).toHaveBeenCalledOnce();
    expect(store.configurationMessagingTest()?.success).toBe(true);

    store.clearFeedback();

    expect(store.configurationMessagingDestinationToken()).toBe('');
  });
it('fails closed through the backend when browser readiness cannot be created', async () => {
    const configured = operatorConfiguration();
    configured.firebase = {
      ...configured.firebase,
      projectId: 'community-project',
      messagingCredentialConfigured: true,
      publicConfiguration: {
        ...configured.firebase.publicConfiguration,
        revision: 8,
        projectId: 'community-project',
        appId: '1:123456789:web:operator',
        vapidKey: 'public-vapid-key'
      }
    };
    loadConfiguration.mockResolvedValue(configured);
    createBrowserReadinessLease.mockRejectedValue(
      new Error('operator.configuration.test.failed')
    );
    testConfiguration.mockResolvedValue({
      kind: 'FIREBASE_MESSAGING',
      success: false,
      message: 'operator.configuration.test.failed',
      testedAt: '2026-07-28T18:05:00.000Z',
      firebase: {
        ...configured.firebase,
        messagingTestedAt: null
      }
    });
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadConfiguration();

    await store.testConfiguration('FIREBASE_MESSAGING');

    expect(testConfiguration).toHaveBeenCalledWith({
      kind: 'FIREBASE_MESSAGING'
    });
    expect(store.configurationMessagingTest()?.success).toBe(false);
  });
it('applies authoritative Firebase deactivation from a failed backend test', async () => {
    const active = operatorConfiguration();
    active.firebase = {
      ...active.firebase,
      active: true,
      activatedAt: '2026-07-28T17:00:00.000Z'
    };
    loadConfiguration.mockResolvedValue(active);
    testConfiguration.mockResolvedValue({
      kind: 'FIREBASE_AUTHENTICATION',
      success: false,
      message: 'Firebase authentication test failed.',
      testedAt: '2026-07-28T18:10:00.000Z',
      firebase: {
        ...active.firebase,
        active: false,
        readyToActivate: false,
        authenticationTestedAt: null,
        activatedAt: null
      }
    });
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadConfiguration();
    store.setConfigurationFirebase({
      apiKey: 'unsaved-browser-api-key'
    });

    await store.testConfiguration('FIREBASE_AUTHENTICATION');

    expect(store.configuration()?.firebase.active).toBe(false);
    expect(store.configuration()?.firebase.activatedAt).toBeNull();
    expect(store.configurationDraft()?.firebase.apiKey)
      .toBe('unsaved-browser-api-key');
    expect(refreshFirebaseApp).toHaveBeenCalledOnce();
  });
it('normalizes and saves root administrator and social-link configuration', async () => {
    const initial = operatorConfiguration();
    loadConfiguration.mockResolvedValue(initial);
    saveConfiguration.mockImplementation(async request => ({
      ...initial,
      adminEmails: request.adminEmails,
      privacyContact: {
        configured: Boolean(
          request.privacyContact.dataControllerName
          && request.privacyContact.privacyContactEmail
        ),
        dataControllerName:
          request.privacyContact.dataControllerName.trim(),
        privacyContactEmail:
          request.privacyContact.privacyContactEmail.trim().toLowerCase()
      },
      socialLinks: request.socialLinks,
      updatedAt: '2026-07-28T19:00:00.000Z'
    }));
    const store = TestBed.inject(OperatorWorkspaceStore);

    await store.loadConfiguration();
    store.setConfigurationAdminEmailsInput(
      ' Owner@Example.test, owner@example.test\nadmin@example.test '
    );
    store.setConfigurationPrivacyContact({
      dataControllerName: '  Example Operator s.r.o.  ',
      privacyContactEmail: ' Privacy@Example.test '
    });
    store.addConfigurationSocialLink();
    store.setConfigurationSocialLink(0, {
      provider: 'community',
      label: 'Community',
      url: 'https://community.example.test',
      icon: 'forum',
      handle: '@community'
    });

    await store.saveConfiguration('save-social-links');

    expect(saveConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmails: ['owner@example.test', 'admin@example.test'],
        privacyContact: {
          dataControllerName: '  Example Operator s.r.o.  ',
          privacyContactEmail: ' Privacy@Example.test '
        },
        socialLinks: [{
          provider: 'community',
          label: 'Community',
          url: 'https://community.example.test/',
          icon: 'forum',
          handle: '@community'
        }]
      })
    );
    expect(store.configuration()?.adminEmails).toEqual([
      'owner@example.test',
      'admin@example.test'
    ]);
    expect(store.configuration()?.privacyContact).toEqual({
      configured: true,
      dataControllerName: 'Example Operator s.r.o.',
      privacyContactEmail: 'privacy@example.test'
    });
    expect(store.configurationPrivacyContactReady()).toBe(true);
    expect(applyPrivacyContact).toHaveBeenLastCalledWith(
      store.configuration()?.privacyContact
    );
    expect(store.configuration()?.socialLinks[0]?.provider).toBe('community');
  });
it('rejects a partial privacy contact before saving', async () => {
    loadConfiguration.mockResolvedValue(operatorConfiguration());
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadConfiguration();
    store.setConfigurationPrivacyContact({
      dataControllerName: 'Example Operator s.r.o.',
      privacyContactEmail: ''
    });

    await store.saveConfiguration('save-privacy-contact');

    expect(store.configurationPrivacyContactValidationKey())
      .toBe('operator.configuration.privacy.contact.incomplete');
    expect(saveConfiguration).not.toHaveBeenCalled();
  });
 it('clears write-only Firebase and TLS credentials on close without discarding server settings', async () => {
    loadConfiguration.mockResolvedValue(operatorConfiguration());
    const store = TestBed.inject(OperatorWorkspaceStore);
    store.clearConfigurationCredentialDrafts();
    expect(store.tlsConfigurationDraft()).toBeNull();

    await store.loadConfiguration();
    store.setConfigurationFirebase({ authenticationCredential: 'temporary-auth', messagingCredential: 'temporary-push' });
    store.setConfigurationMessagingDestinationToken('temporary-device');
    store.setTlsConfiguration({
      enabled: true, mode: 'MANUAL', domain: 'app.example.test',
      certificate: 'sample certificate', privateKey: 'sample key'
    });
    store.clearConfigurationCredentialDrafts();
    expect(store.configurationDraft()?.firebase.authenticationCredential).toBe('');
    expect(store.configurationDraft()?.firebase.messagingCredential).toBe('');
    expect(store.configurationMessagingDestinationToken()).toBe('');
    expect(store.tlsConfigurationDraft()).toMatchObject({
      enabled: true, mode: 'MANUAL', domain: 'app.example.test', certificate: '', privateKey: ''
    });
 });
it('keeps HTTPS toggles in the draft until the TLS block is saved', async () => {
    const workspace = TestBed.inject(OperatorWorkspaceStore);
    loadConfiguration.mockResolvedValue(operatorConfiguration());
    await workspace.loadConfiguration();

    workspace.setTlsConfiguration({
      enabled: true,
      domain: 'app.example.test',
      contactEmail: 'operator@example.test',
      autoRenew: false
    });

    expect(saveTlsConfiguration).not.toHaveBeenCalled();
    saveTlsConfiguration.mockResolvedValue({
      jobId: 'tls_0123456789abcdef0123456789abcdef',
      phase: 'COMPLETED',
      percent: 100,
      message: 'operator.configuration.tls.saved',
      updatedAt: '2026-07-29T18:00:00.000Z',
      configuration: {
        capability: 'AVAILABLE',
        unavailableReason: null,
        enabled: true,
        mode: 'AUTOMATIC',
        domain: 'app.example.test',
        contactEmail: 'operator@example.test',
        autoRenew: false,
        certificateConfigured: true,
        certificateIssuer: 'Let’s Encrypt',
        certificateExpiresAt: '2026-10-27T18:00:00.000Z',
        updatedAt: '2026-07-29T18:00:00.000Z'
      }
    });

    await workspace.saveTlsConfiguration();

    expect(saveTlsConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        domain: 'app.example.test',
        autoRenew: false
      })
    );
    expect(workspace.tlsConfiguration()?.enabled).toBe(true);
    expect(workspace.tlsConfiguration()?.updatedAt)
      .toBe('2026-07-29T18:00:00.000Z');
  });
it('flashes TLS test feedback like the Firebase header tests', async () => {
    vi.useFakeTimers();
    const workspace = TestBed.inject(OperatorWorkspaceStore);
    loadConfiguration.mockResolvedValue(operatorConfiguration());
    await workspace.loadConfiguration();
    workspace.setTlsConfiguration({
      enabled: true,
      domain: 'app.example.test',
      contactEmail: 'operator@example.test'
    });
    testTlsConfiguration.mockResolvedValue({
      jobId: 'tls_0123456789abcdef0123456789abcdef',
      phase: 'COMPLETED',
      percent: 100,
      message: 'operator.configuration.tls.test.domain.success',
      updatedAt: '2026-07-30T09:00:00.000Z',
      configuration: null
    });

    await workspace.testTlsConfiguration('DOMAIN');

    expect(workspace.tlsDomainFeedback()).toBe('success');
    vi.advanceTimersByTime(1000);
    expect(workspace.tlsDomainFeedback()).toBeNull();
  });
it('flashes TLS save success and error feedback for one second', async () => {
    vi.useFakeTimers();
    const workspace = TestBed.inject(OperatorWorkspaceStore);
    loadConfiguration.mockResolvedValue(operatorConfiguration());
    await workspace.loadConfiguration();
    workspace.setTlsConfiguration({
      enabled: true,
      domain: 'app.example.test',
      contactEmail: 'operator@example.test'
    });
    saveTlsConfiguration.mockResolvedValue({
      jobId: 'tls_0123456789abcdef0123456789abcdef',
      phase: 'COMPLETED',
      percent: 100,
      message: 'operator.configuration.tls.saved',
      updatedAt: '2026-07-30T09:00:00.000Z',
      configuration: {
        capability: 'AVAILABLE',
        unavailableReason: null,
        enabled: true,
        mode: 'AUTOMATIC',
        domain: 'app.example.test',
        contactEmail: 'operator@example.test',
        autoRenew: true,
        certificateConfigured: true,
        certificateIssuer: 'Let’s Encrypt',
        certificateExpiresAt: '2026-10-28T09:00:00.000Z',
        updatedAt: '2026-07-30T09:00:00.000Z'
      }
    });

    await workspace.saveTlsConfiguration();

    expect(workspace.tlsSaveFeedback()).toBe('success');
    vi.advanceTimersByTime(1000);
    expect(workspace.tlsSaveFeedback()).toBeNull();

    saveTlsConfiguration.mockRejectedValue(new Error('TLS save failed'));
    await workspace.saveTlsConfiguration();

    expect(workspace.tlsSaveFeedback()).toBe('error');
    vi.advanceTimersByTime(1000);
    expect(workspace.tlsSaveFeedback()).toBeNull();
  });
it('reports completion once through progress without a duplicate success notice', async () => {
    const completed: OperatorDeploymentUpdateDto = {
      ...deploymentUpdate('1.0.0-qa.2'), currentVersion: '1.0.0-qa.2', updateAvailable: false,
      progress: { phase: 'COMPLETED', percent: 100, bytesDownloaded: 100,
        bytesTotal: 100, message: null, updatedAt: null }
    };
    applyDeploymentUpdate.mockResolvedValue(completed);
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.applyDeploymentUpdate();
    expect(store.deploymentUpdate()).toEqual(completed);
    expect(store.notice()).toBe('');
    expect(reloadAfterDeploymentChange).toHaveBeenCalledTimes(1);
    expect(store.busyAction()).toBeNull();
  });
it('keeps a failed update message only in the progress result and releases busy state', async () => {
    const failed = { currentVersion: '1.0.0-qa.1', availableVersion: '1.0.0-qa.2',
      updateAvailable: true, lastCheckedAt: null, lastUpdatedAt: null,
      progress: { phase: 'FAILED' as const, percent: 20, bytesDownloaded: 10, bytesTotal: 100,
        message: 'operator.update.error.failed', updatedAt: null } };
    applyDeploymentUpdate.mockResolvedValue(failed);
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.applyDeploymentUpdate();
    expect(store.deploymentUpdate()).toEqual(failed);
    expect(reloadAfterDeploymentChange).not.toHaveBeenCalled();
    expect(store.error()).toBe('');
    expect(store.busyAction()).toBeNull();
  });
it('reloads after a successful rollback and keeps actions busy while refreshing the worker', async () => {
    const completed: OperatorDeploymentUpdateDto = {
      ...deploymentUpdate('1.0.0-qa.1'),
      progress: { phase: 'COMPLETED', percent: 100, bytesDownloaded: 100,
        bytesTotal: 100, message: null, updatedAt: null }
    };
    rollbackDeploymentUpdate.mockResolvedValue(completed);
    const store = TestBed.inject(OperatorWorkspaceStore);
    reloadAfterDeploymentChange.mockImplementation(async () => {
      expect(store.deploymentUpdate()).toEqual(completed);
      expect(store.busyAction()).toBe('rollback-update');
    });
    await store.rollbackDeploymentUpdate();
    expect(reloadAfterDeploymentChange).toHaveBeenCalledTimes(1);
  });
it('shows the actual rollback target during installation and does not reload before completion', async () => {
    const baseline = { ...deploymentUpdate('1.0.0-qa.2'),
      currentVersion: '1.0.0-qa.2', rollback: { jobId: 'completed-update',
        fromVersion: '1.0.0-qa.2', targetVersion: '1.0.0-qa.1', artifactSha256: 'verified-digest' } };
    loadDeploymentUpdate.mockResolvedValue(baseline);
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadDeploymentUpdate();
    rollbackDeploymentUpdate.mockImplementation(async onProgress => {
      const progress = { phase: 'WAITING_FOR_HEALTH', percent: 96, bytesDownloaded: 100,
        bytesTotal: 100, message: null, updatedAt: null };
      onProgress(progress);
      expect(store.deploymentUpdate()?.availableVersion).toBe('1.0.0-qa.1');
      expect(reloadAfterDeploymentChange).not.toHaveBeenCalled();
      return { ...baseline, progress };
    });
    await store.rollbackDeploymentUpdate();
    expect(reloadAfterDeploymentChange).not.toHaveBeenCalled();
  });
it('does not reload when a completed historical job is loaded again', async () => {
    loadDeploymentUpdate.mockResolvedValue({ ...deploymentUpdate('1.0.0-qa.2'),
      progress: { phase: 'COMPLETED', percent: 100, bytesDownloaded: 100,
        bytesTotal: 100, message: null, updatedAt: null } });
    const store = TestBed.inject(OperatorWorkspaceStore);
    await store.loadDeploymentUpdate();
    await store.refreshDeploymentUpdate();
    expect(reloadAfterDeploymentChange).not.toHaveBeenCalled();
  });
it('uses the workspace update snapshot until an explicit refresh', async () => {
    const initial = deploymentUpdate('1.1.0');
    const refreshed = deploymentUpdate('1.2.0');
    loadDeploymentUpdate
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed);
    const store = TestBed.inject(OperatorWorkspaceStore);

    expect(await store.loadDeploymentUpdate()).toEqual(initial);
    expect(await store.loadDeploymentUpdate()).toEqual(initial);
    expect(loadDeploymentUpdate).toHaveBeenCalledTimes(1);

    expect(await store.refreshDeploymentUpdate()).toEqual(refreshed);
    expect(store.deploymentUpdate()).toEqual(refreshed);
    expect(loadDeploymentUpdate).toHaveBeenCalledTimes(2);
  });

  it('coalesces background update checks and retries without showing a stale error', async () => {
    const expected = deploymentUpdate('1.2.0');
    loadDeploymentUpdate.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(expected);
    const store = TestBed.inject(OperatorWorkspaceStore);
    expect(await store.preloadDeploymentUpdate()).toBeNull();
    expect(store.error()).toBe('');
    const first = store.preloadDeploymentUpdate();
    const second = store.preloadDeploymentUpdate();
    expect(await Promise.all([first, second])).toEqual([expected, expected]);
    expect(await store.preloadDeploymentUpdate()).toEqual(expected);
    expect(loadDeploymentUpdate).toHaveBeenCalledTimes(2);
  });

  it('discards the last account’s in-flight update before publishing a cached snapshot', async () => {
    const store = TestBed.inject(OperatorWorkspaceStore);
    const session = vi.spyOn(TestBed.inject(SessionService), 'currentSession');
    const authenticated = {kind: 'authenticated', profile: {id: 'admin'}} as const;
    session.mockReturnValue(authenticated as ReturnType<SessionService['currentSession']>);
    loadDeploymentUpdate.mockResolvedValue(deploymentUpdate('1.3.0'));
    const first = store.preloadDeploymentUpdate();
    session.mockReturnValue(null);
    expect(await first).toBeNull();
    expect(store.deploymentUpdate()).toBeNull();
    session.mockRestore();
  });

  it.each([
    [{error: { message: '  server message ' }, message: 'client message'}, 'server message'],
    [{error: { detail: ' server detail ' }}, 'server detail'],
    [{name: 'TimeoutError', message: 'raw'}, 'timeout'],
    [{message: '  '}, 'fallback'],
    [null, 'fallback']
  ] as const)('uses the appropriate operator message for %j', (error, expected) => {
    expect(operatorMessageFromError(error, 'fallback', 'timeout')).toBe(expected);
  });

 describe('configuration popup actions', () => {
    function controls() {
      return TestBed.runInInjectionContext(() => new ConfigurationControls());
    }

    async function loaded(configuration = operatorConfiguration()) {
      loadConfiguration.mockResolvedValue(configuration);
      saveConfiguration.mockImplementation(async request => ({
        ...configuration, ...request, firebase: configuration.firebase
      }));
      const ui = controls();
      await ui.workspace.loadConfiguration();
      return ui;
    }

    it('saves an older deployment draft without integration settings and allows adding an origin', async () => {
      class LegacyWorkspace extends OperatorWorkspaceStore {
        protected override readonly configurationDraftFrom = (configuration: OperatorConfigurationDto) => {
          const draft = operatorDraft(configuration);
          delete draft.integration;
          return draft;
        };
      }
      const store = TestBed.runInInjectionContext(() => new LegacyWorkspace());
      TestBed.tick();
      loadConfiguration.mockResolvedValueOnce(operatorConfiguration());
      saveConfiguration.mockResolvedValueOnce(operatorConfiguration());
      await store.loadConfiguration();
      expect(store.configurationDirty()).toBe(false);
      store.setConfigurationBranding({ productName: 'Community' });
      await store.saveConfiguration('save-branding');
      expect(saveConfiguration.mock.calls[0]![0].integration).toEqual({ publicBaseUrl: '' });
      store.setConfigurationIntegration({ publicBaseUrl: 'https://community.test' });
      expect(store.configurationDraft()?.integration).toEqual({ publicBaseUrl: 'https://community.test' });
      expect(store.configurationDirty()).toBe(true);
    });

    it('preserves links and the TLS mode when a menu selection lacks its target', async () => {
      const ui = await loaded();
      await ui.select(ui['configurationSocialLinkActionItems']()[0]!);
      const remove = ui['configurationSocialLinkRemoveItems'](0)[0]!;
      await ui.select({ ...remove, context: { action: 'remove-social-link' } });
      await ui.select({ id: 'mode', label: 'Mode', context: { action: 'set-tls-mode' } });
      expect(ui.workspace.configurationDraft()?.socialLinks).toHaveLength(1);
      expect(ui.workspace.tlsConfigurationDraft()?.mode).toBe('AUTOMATIC');
    });

    it('clears contact and token fields when a form is reset or partially populated', async () => {
      const ui = await loaded();
      const store = ui.workspace;
      store.setConfigurationAdminEmailsInput('owner@example.test');
      ui['onConfigurationAdminEmailsChange']({});
      expect(store.configurationAdminEmailsInput()).toBe('');
      ui['onConfigurationPrivacyContactChange']({ privacyContactEmail: 'contact@example.test' });
      expect(store.configurationDraft()?.privacyContact).toEqual({
        dataControllerName: '', privacyContactEmail: 'contact@example.test'
      });
      store.setConfigurationAdminEmailsInput('owner@example.test');
      store.setConfigurationMessagingDestinationToken('phone');
      const fields = JSON.parse('{"administrators":null,"token":null}');
      store.setConfigurationAdminEmailsInput(fields.administrators);
      store.setConfigurationMessagingDestinationToken(fields.token);
      expect(store.configurationDraft()?.adminEmails).toEqual([]);
      expect(store.configurationMessagingDestinationToken()).toBe('');
    });

    it('accepts a Firebase probe before loading settings without inventing a draft or retaining stale results', async () => {
      const store = controls().workspace;
      TestBed.tick();
      const result = {
        kind: 'FIREBASE_AUTHENTICATION', success: true, message: 'Ready',
        testedAt: '2026-07-28T18:00:00.000Z', firebase: operatorConfiguration().firebase
      };
      testConfiguration.mockResolvedValueOnce(result).mockResolvedValueOnce(null);
      await store.testConfiguration('FIREBASE_AUTHENTICATION');
      expect(store.configuration()).toBeNull();
      expect(store.configurationAuthenticationTest()).toEqual(result);
      await store.testConfiguration('FIREBASE_AUTHENTICATION');
      expect(store.configurationAuthenticationTest()).toBeNull();
      expect(store.configurationAuthenticationFeedback()).toBeNull();
      expect(store.error()).toBe('');
    });

    it('discards the delayed TLS reload from a completed save after logout', async () => {
      const { workspace: store } = await loaded();
      TestBed.tick();
      const saved = { ...store.tlsConfiguration(), enabled: true, domain: 'old.example.test', contactEmail: 'admin@example.test' };
      store.setTlsConfiguration({ enabled: true, domain: saved.domain, contactEmail: saved.contactEmail });
      saveTlsConfiguration.mockResolvedValueOnce({ phase: 'COMPLETED', message: 'saved' });
      let finish!: () => void;
      loadTlsConfiguration.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(saved);
      }));
      const pending = store.saveTlsConfiguration();
      await vi.waitFor(() => expect(loadTlsConfiguration).toHaveBeenCalledTimes(2));
      session.set(null);
      TestBed.tick();
      finish();
      await pending;
      expect(store.tlsConfiguration()).toBeNull();
      expect(store.tlsConfigurationDraft()).toBeNull();
      expect(store.tlsSaveFeedback()).toBeNull();
      expect(store.notice()).toBe('');
    });

    it.each(['save', 'domain'])('discards late TLS %s feedback on logout', async action => {
      const { workspace: store } = await loaded();
      TestBed.tick();
      store.setTlsConfiguration({ enabled: true, domain: 'app.example.test', contactEmail: 'admin@example.test' });
      const operation = action === 'save' ? saveTlsConfiguration : testTlsConfiguration;
      operation.mockResolvedValueOnce({ phase: 'COMPLETED', message: 'ok' });
      const pending = action === 'save' ? store.saveTlsConfiguration() : store.testTlsConfiguration('DOMAIN');
      expect(operation).toHaveBeenCalledOnce();
      session.set(null);
      TestBed.tick();
      expect(await pending).toBeNull();
      expect(store.tlsJob()).toBeNull();
      expect(store.tlsSaveFeedback()).toBeNull();
      expect(store.tlsDomainFeedback()).toBeNull();
      expect(store.error()).toBe('');
    });

    it('waits for the first deployment snapshot before publishing installation progress', async () => {
      const store = controls().workspace;
      TestBed.tick();
      const result = deploymentUpdate('1.2.0');
      const snapshots: (OperatorDeploymentUpdateDto | null)[] = [];
      applyDeploymentUpdate.mockImplementationOnce(async progress => {
        progress({ ...result.progress, phase: 'INSTALLING', percent: 84 });
        snapshots.push(store.deploymentUpdate());
        return result;
      });
      await store.applyDeploymentUpdate();
      expect(snapshots).toEqual([null]);
      expect(store.deploymentUpdate()).toEqual(result);
    });

    it('locks editing before loading and allows other changes if the TLS endpoint fails', async () => {
      const ui = controls();
      const store = ui.workspace;
      expect(store.configurationDirty()).toBe(false);
      expect(ui['configurationDisabled']()).toBe(true);
      expect(ui['configurationSocialLinkActionItems']()[0]?.disabled).toBe(true);
      expect(ui['configurationBrandingActionItems']()[0]?.disabled).toBe(true);
      expect(ui['configurationPrivacyContactFormValue']()).toEqual({ dataControllerName: '', privacyContactEmail: '' });
      expect(await store.saveConfiguration('save-branding')).toBeNull();
      expect(store.error()).toBe('operator.configuration.backend.unavailable');
      expect(saveConfiguration).not.toHaveBeenCalled();
      loadConfiguration.mockResolvedValue(operatorConfiguration());
      loadTlsConfiguration.mockRejectedValue(new Error('unsupported'));
      await store.loadConfiguration();
      expect(store.configurationUploadOwnerId()).toBe('operator-fixture');
      expect(ui['configurationDisabled']()).toBe(false);
      expect(ui['configurationTlsModeTrigger']().disabled).toBe(true);
      ui['toggleTlsEnabled'](new Event('click'));
      expect(store.tlsConfigurationDraft()).toBeNull();
      expect(ui['showTlsSaveAction']()).toBe(false);
    });

    it('validates branding by Unicode character position and retains the first uploaded logo', async () => {
      const ui = await loaded();
      const store = ui.workspace;
      expect(ui['brandingLogoCharacterIndexInvalid']()).toBe(false);
      expect(store.configurationDirty()).toBe(false);
      store.setConfigurationBranding({ productName: '  ' });
      expect(store.configurationBrandingReady()).toBe(false);
      expect(ui['configurationBrandingActionItems']()[0]?.disabled).toBe(true);
      store.setConfigurationBranding({ productName: ' 🏠A ' });
      for (const value of ['2', -2, 0.5]) {
        ui['onBrandingLogoCharacterIndexChange'](value);
        expect(ui['brandingLogoCharacterIndexInvalid']()).toBe(true);
        expect(ui['configurationBrandingActionItems']()[0]?.disabled).toBe(true);
      }
      ui['onBrandingLogoChange']([]);
      ui['onBrandingLogoCharacterIndexChange'](' ');
      expect(store.configurationDraft()?.branding).toMatchObject({ logoCharacterIndex: 0, logoUrl: '' });
      ui['onBrandingLogoChange'](['/logo.webp', '/ignored.webp']);
      ui['onBrandingLogoCharacterIndexChange']('1');
      expect(store.configurationDirty()).toBe(true);
      expect(ui['brandingLogoCharacterIndexInvalid']()).toBe(false);
      const [save] = ui['configurationBrandingActionItems']();
      expect(save!.disabled).toBe(false);
      const saving = ui.select(save!);
      expect(ui['configurationBrandingActionItems']()[0]?.progress?.state).toBe('loading');
      await saving;
      expect(saveConfiguration.mock.calls[0]![0].branding).toMatchObject({ logoCharacterIndex: 1, logoUrl: '/logo.webp' });
      expect(store.notice()).toBe('operator.configuration.branding.saved');
    });

    it('binds administrator form validation to the edited draft and sends a deduplicated list', async () => {
      const ui = await loaded();
      const field = ui['configurationAdminEmailsFormModel']().steps[0]!.controls[0]!;
      expect(field.bind).toBe('adminEmailsText');
      const error = field.validationError;
      ui['onConfigurationAdminEmailsChange']({ adminEmailsText: 'wrong' });
      expect(typeof error === 'function' && error('wrong', ui['configurationAdminEmailsFormValue']()))
        .toBe('operator.configuration.admin.email.invalid');
      expect(ui['configurationAdminEmailActionItems']()[0]?.disabled).toBe(true);
      expect(await ui.workspace.saveConfiguration('save-admin-emails')).toBeNull();
      expect(saveConfiguration).not.toHaveBeenCalled();
      ui['onConfigurationAdminEmailsChange'](null);
      expect(ui['configurationAdminEmailsFormValue']()).toEqual({ adminEmailsText: '' });
      ui['onConfigurationAdminEmailsChange']({ adminEmailsText: ' Owner@example.test, owner@example.test ' });
      expect(ui.workspace.configurationDirty()).toBe(true);
      const [save] = ui['configurationAdminEmailActionItems']();
      expect(save!.disabled).toBe(false);
      const saving = ui.select(save!);
      expect(ui['configurationAdminEmailActionItems']()[0]?.progress?.state).toBe('loading');
      await saving;
      expect(saveConfiguration.mock.calls[0]![0].adminEmails).toEqual(['owner@example.test']);
      expect(ui.workspace.notice()).toBe('operator.configuration.admin.saved');
    });

    it('reports an incomplete contact on both fields and publishes the corrected contact', async () => {
      const ui = await loaded();
      ui['onConfigurationPrivacyContactChange']({ dataControllerName: 'Community' });
      const fields = ui['configurationPrivacyContactFormModel']().steps[0]!.controls;
      expect(fields.map(field => field.bind)).toEqual(['dataControllerName', 'privacyContactEmail']);
      for (const field of fields) {
        const error = field.validationError;
        expect(typeof error === 'function' && error('', ui['configurationPrivacyContactFormValue']()))
          .toBe('operator.configuration.privacy.contact.incomplete');
      }
      expect(ui['configurationPrivacyContactActionItems']()[0]?.disabled).toBe(true);
      ui['onConfigurationPrivacyContactChange'](false);
      expect(ui.workspace.configurationDirty()).toBe(false);
      const contact = { dataControllerName: 'Community', privacyContactEmail: 'contact@example.test' };
      ui['onConfigurationPrivacyContactChange'](contact);
      expect(ui['configurationPrivacyContactFormValue']()).toEqual(contact);
      expect(ui.workspace.configurationDirty()).toBe(true);
      const [save] = ui['configurationPrivacyContactActionItems']();
      expect(save!.disabled).toBe(false);
      const saving = ui.select(save!);
      expect(ui['configurationPrivacyContactActionItems']()[0]?.progress?.state).toBe('loading');
      await saving;
      expect(applyPrivacyContact).toHaveBeenLastCalledWith(contact);
      expect(ui.workspace.notice()).toBe('operator.configuration.privacy.contact.saved');
    });

    it('enforces the twelve-link limit, removes the selected row and normalizes the remaining link', async () => {
      const ui = await loaded();
      expect(ui['socialLinkUrlConfig']()).toMatchObject({ required: true, placeholder: 'https://' });
      const add = ui['configurationSocialLinkActionItems']()[0]!;
      for (let i = 0; i < 13; i++) await ui.select(add);
      expect(ui.workspace.configurationDraft()?.socialLinks).toHaveLength(12);
      expect(ui['configurationSocialLinkActionItems']().map(item => item.disabled)).toEqual([true, true]);
      ui['setConfigurationSocialLink'](1, { provider: 'forum', label: 'Forum', url: 'https://forum.example.test' });
      await ui.select(ui['configurationSocialLinkRemoveItems'](0)[0]!);
      for (let i = 10; i > 0; i--) await ui.select(ui['configurationSocialLinkRemoveItems'](i)[0]!);
      ui['setConfigurationSocialLink'](11, { label: 'stale' });
      await ui.select(ui['configurationSocialLinkRemoveItems'](11)[0]!);
      expect(ui.workspace.configurationDirty()).toBe(true);
      const [, save] = ui['configurationSocialLinkActionItems']();
      expect(save!.disabled).toBe(false);
      const saving = ui.select(save!);
      expect(ui['configurationSocialLinkActionItems']()[1]?.progress?.state).toBe('loading');
      await saving;
      expect(saveConfiguration.mock.calls[0]![0].socialLinks).toEqual([
        expect.objectContaining({ label: 'Forum', url: 'https://forum.example.test/' })
      ]);
      expect(ui.workspace.notice()).toBe('operator.configuration.social.saved');
    });

    it('rejects invalid integration origins and saves the canonical base URL', async () => {
      const ui = await loaded();
      const store = ui.workspace;
      expect(ui['configurationIntegrationPublicBaseUrlConfig']()).toMatchObject({
        required: true, label: 'operator.configuration.integration.public.url'
      });
      expect(store.configurationIntegrationValidationKey()).toBe('operator.configuration.integration.public.url.required');
      for (const publicBaseUrl of ['http://example.test', 'invalid', 'https://app.test?debug=true', 'https://app.test#route']) {
        store.setConfigurationIntegration({ publicBaseUrl });
        expect(ui['configurationIntegrationActionItems']()[0]?.disabled).toBe(true);
        expect(await store.saveConfiguration('save-integration')).toBeNull();
      }
      expect(saveConfiguration).not.toHaveBeenCalled();
      store.setConfigurationIntegration({ publicBaseUrl: ' https://APP.test/tools/// ' });
      expect(store.configurationDirty()).toBe(true);
      const [save] = ui['configurationIntegrationActionItems']();
      expect(save!.disabled).toBe(false);
      const saving = ui.select(save!);
      expect(ui['configurationIntegrationActionItems']()[0]?.progress?.state).toBe('loading');
      await saving;
      expect(saveConfiguration.mock.calls[0]![0].integration).toEqual({ publicBaseUrl: 'https://app.test/tools' });
      expect(store.notice()).toBe('operator.configuration.integration.saved');
      expect(store.configurationDirty()).toBe(false);
    });

    function firebaseRegistration() {
      const configuration = operatorConfiguration();
      Object.assign(configuration.firebase, {
        authenticationCredentialConfigured: true, messagingCredentialConfigured: true, projectId: 'community'
      });
      Object.assign(configuration.firebase.publicConfiguration, {
        projectId: 'community', apiKey: 'browser-id', authDomain: 'community.example.test',
        messagingSenderId: '123', appId: 'web:community', vapidKey: 'test-key', measurementId: 'test-measure'
      });
      return configuration;
    }

    it('requires both local capability tests before activating a saved Firebase revision', async () => {
      vi.useFakeTimers();
      const config = firebaseRegistration();
      const ui = await loaded(config);
      const store = ui.workspace;
      expect(ui['configurationFirebaseSaveActionItems']()[1]?.disabled).toBe(true);
      testConfiguration.mockImplementation(async ({ kind }) => ({ kind, success: true, message: 'ok', firebase: null }));
      const [auth, messaging] = ui['configurationFirebaseTestActionItems']();
      expect([auth!.disabled, messaging!.disabled]).toEqual([false, false]);
      const pending = ui.select(auth!);
      expect(ui['configurationFirebaseTestActionItems']()[0]?.progress?.state).toBe('loading');
      await pending;
      expect(ui['configurationFirebaseTestActionItems']()[0]).toMatchObject({
        icon: 'check_circle', palette: 'green', disabled: true, progress: { state: 'success' }
      });
      expect(ui['configurationFirebaseSaveActionItems']()[1]?.disabled).toBe(true);
      store.setConfigurationMessagingDestinationToken(' target ');
      await ui.select(messaging!);
      expect(testConfiguration).toHaveBeenLastCalledWith({ kind: 'FIREBASE_MESSAGING', destinationToken: 'target' });
      expect(ui['configurationFirebaseTestActionItems']()[1]).toMatchObject({
        icon: 'check_circle', palette: 'green', disabled: true, progress: { state: 'success' }
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(ui['configurationFirebaseTestActionItems']().map(item => item.disabled)).toEqual([false, false]);
      const activate = ui['configurationFirebaseSaveActionItems']()[1]!;
      expect(activate.disabled).toBe(false);
      activateFirebase.mockResolvedValue({ ...config, firebase: { ...config.firebase, active: true } });
      const activation = ui.select(activate);
      expect(ui['configurationFirebaseSaveActionItems']()[1]?.progress?.state).toBe('loading');
      await activation;
      expect(ui['configurationFirebaseSaveActionItems']()[1]).toMatchObject({
        icon: 'verified', disabled: true, label: 'operator.configuration.firebase.active'
      });
      expect(store.notice()).toBe('operator.configuration.firebase.activated');
      expect(refreshFirebaseApp).toHaveBeenCalledTimes(3);
    });

    it('invalidates activation while editing, even when the previous revision was ready', async () => {
      const config = firebaseRegistration();
      config.firebase.readyToActivate = true;
      const ui = await loaded(config);
      const store = ui.workspace;
      expect(ui['configurationFirebaseSaveActionItems']()[1]?.disabled).toBe(false);
      store.setConfigurationFirebase({ apiKey: 'replacement' });
      expect(store.configurationDirty()).toBe(true);
      expect(ui['configurationFirebaseTestActionItems']().every(item => item.disabled)).toBe(true);
      expect(ui['configurationFirebaseSaveActionItems']()[1]?.disabled).toBe(true);
      saveConfiguration.mockRejectedValueOnce(new Error('save failed'));
      const save = ui['configurationFirebaseSaveActionItems']()[0]!;
      expect(save.disabled).toBe(false);
      const failedSave = ui.select(save);
      expect(ui['configurationFirebaseSaveActionItems']()[0]?.progress?.state).toBe('loading');
      await failedSave;
      expect(store.error()).toBeTruthy();
      expect(store.configurationFirebaseDirty()).toBe(true);
      expect(refreshFirebaseApp).toHaveBeenCalledOnce();
      await ui.select(save);
      expect(store.notice()).toBe('operator.configuration.firebase.saved');
      expect(store.configurationFirebaseDirty()).toBe(false);
      expect(refreshFirebaseApp).toHaveBeenCalledTimes(2);
      activateFirebase.mockRejectedValueOnce(new Error('stale'));
      await ui.select(ui['configurationFirebaseSaveActionItems']()[1]!);
      expect(store.error()).toBeTruthy();
      expect(store.configuration()?.firebase.active).toBe(false);
      expect(refreshFirebaseApp).toHaveBeenCalledTimes(3);
    });

    it('shows independent Firebase failures and allows retry when feedback expires', async () => {
      vi.useFakeTimers();
      const ui = await loaded(firebaseRegistration());
      testConfiguration.mockRejectedValue(new Error('offline'));
      for (const action of ui['configurationFirebaseTestActionItems']()) await ui.select(action);
      for (const action of ui['configurationFirebaseTestActionItems']()) {
        expect(action).toMatchObject({ icon: 'error_outline', palette: 'red', disabled: true, progress: { state: 'error' } });
      }
      expect(ui.workspace.configurationAuthenticationTest()).toMatchObject({ success: false, kind: 'FIREBASE_AUTHENTICATION' });
      expect(ui.workspace.configurationMessagingTest()).toMatchObject({ success: false, kind: 'FIREBASE_MESSAGING' });
      expect(ui['configurationFirebaseSaveActionItems']()[1]?.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ui['configurationFirebaseTestActionItems']().map(item => item.disabled)).toEqual([false, false]);
    });

    it('prevents automatic renewal in manual TLS mode and blocks invalid domains and partial submissions', async () => {
      vi.useFakeTimers();
      const ui = await loaded();
      const store = ui.workspace;
      const event = new Event('click', { cancelable: true });
      expect(ui['showTlsSaveAction']()).toBe(false);
      expect(ui['configurationTlsAutoRenewItems']()[0]?.disabled).toBe(true);
      ui['toggleTlsEnabled'](event);
      expect(event.defaultPrevented).toBe(true);
      expect(ui['showTlsSaveAction']()).toBe(true);
      expect(ui['configurationTlsModeTrigger']().icon).toBe('workspace_premium');
      expect(ui['configurationTlsAutoRenewItems']()[0]).toMatchObject({ checked: true, disabled: false });
      await ui.select(ui['configurationTlsAutoRenewItems']()[0]!);
      expect(store.tlsConfigurationDraft()?.autoRenew).toBe(false);
      store.setTlsConfiguration({ domain: '.invalid' });
      expect(ui['configurationTlsTestActionItems']().every(item => item.disabled)).toBe(true);
      await store.testTlsConfiguration('DOMAIN');
      expect(store.error()).toBe('operator.configuration.tls.validation.invalid');
      expect(testTlsConfiguration).not.toHaveBeenCalled();
      store.setTlsConfiguration({ domain: 'community.example.test', contactEmail: 'wrong' });
      expect(store.tlsConfigurationReady()).toBe(false);
      await ui.select(ui['configurationTlsModeItems']()[1]!);
      expect(ui['configurationTlsModeTrigger']().icon).toBe('key');
      expect(ui['configurationTlsModeItems']().map(item => item.checked)).toEqual([false, true]);
      expect(ui['configurationTlsAutoRenewItems']()[0]?.disabled).toBe(true);
      await ui.select(ui['configurationTlsAutoRenewItems']()[0]!);
      expect(store.tlsConfigurationDraft()?.autoRenew).toBe(false);
      expect(await store.saveTlsConfiguration()).toBeNull();
      expect(ui['configurationTlsSaveActionItems']()[0]).toMatchObject({
        icon: 'error_outline', palette: 'red', disabled: true, progress: { state: 'error' }
      });
      expect(saveTlsConfiguration).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(ui['configurationTlsSaveActionItems']()[0]?.disabled).toBe(true);
    });

    it('reuses an installed manual certificate only for its domain, then reloads the completed disable job', async () => {
      vi.useFakeTimers();
      const installed = {
        capability: 'AVAILABLE', enabled: true, domain: 'site.example.test', mode: 'MANUAL',
        certificateConfigured: true, autoRenew: false, contactEmail: ''
      };
      loadTlsConfiguration.mockResolvedValueOnce(installed).mockResolvedValueOnce({ ...installed, enabled: false });
      const ui = await loaded();
      const store = ui.workspace;
      store.setTlsConfiguration({ domain: 'SITE.example.test' });
      expect(store.tlsConfigurationReady()).toBe(true);
      store.setTlsConfiguration({ domain: 'other.example.test' });
      expect(store.tlsConfigurationReady()).toBe(false);
      ui['toggleTlsEnabled'](new Event('click'));
      expect(ui['showTlsSaveAction']()).toBe(true);
      const [save] = ui['configurationTlsSaveActionItems']();
      expect(save).toMatchObject({ label: 'operator.configuration.tls.disable', disabled: false });
      saveTlsConfiguration.mockResolvedValue({ phase: 'COMPLETED', configuration: null });
      const pending = ui.select(save!);
      expect(ui['configurationTlsSaveActionItems']()[0]?.progress?.state).toBe('loading');
      await pending;
      expect(loadTlsConfiguration).toHaveBeenCalledTimes(2);
      expect(store.tlsConfiguration()?.enabled).toBe(false);
      expect(ui['showTlsSaveAction']()).toBe(false);
      expect(ui['configurationTlsSaveActionItems']()[0]).toMatchObject({
        icon: 'check_circle', palette: 'green', progress: { state: 'success' }
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(ui['configurationTlsSaveActionItems']()[0]?.progress).toBeNull();
    });

    it('clears uploaded data on a pending TLS job and replaces its feedback on a subsequent save', async () => {
      vi.useFakeTimers();
      const store = (await loaded()).workspace;
      store.setTlsConfiguration({
        enabled: true, mode: 'MANUAL', domain: 'app.example.test',
        certificate: 'sample certificate', privateKey: 'sample key'
      });
      saveTlsConfiguration.mockResolvedValueOnce({phase: 'PENDING', message: 'queued'})
        .mockResolvedValueOnce({phase: 'COMPLETED', message: 'installed'});
      await store.saveTlsConfiguration();
      expect(store.notice()).toBe('queued');
      expect(store.tlsConfigurationDraft()).toMatchObject({ certificate: '', privateKey: '' });
      expect(store.tlsSaveFeedback()).toBe('success');
      await vi.advanceTimersByTimeAsync(500);
      store.setTlsConfiguration({ certificate: 'new sample', privateKey: 'new sample' });
      loadTlsConfiguration.mockRejectedValueOnce(new Error('reload unavailable'));
      await store.saveTlsConfiguration();
      expect(store.notice()).toBe('installed');
      expect(store.tlsConfigurationDraft()).toMatchObject({ certificate: '', privateKey: '' });
      await vi.advanceTimersByTimeAsync(500);
      expect(store.tlsSaveFeedback()).toBe('success');
      await vi.advanceTimersByTimeAsync(500);
      expect(store.tlsSaveFeedback()).toBeNull();
    });

    it('separates domain and certificate test feedback and clears the result on edits', async () => {
      vi.useFakeTimers();
      const ui = await loaded();
      ui.workspace.setTlsConfiguration({ enabled: true, domain: 'app.example.test', contactEmail: 'admin@example.test' });
      for (const [index, kind] of ['DOMAIN', 'CERTIFICATE'].entries()) {
        const action = ui['configurationTlsTestActionItems']()[index]!;
        expect(action.disabled).toBe(false);
        testTlsConfiguration.mockRejectedValueOnce(new Error('offline'));
        await ui.select(action);
        expect(testTlsConfiguration).toHaveBeenLastCalledWith(expect.objectContaining({ kind }));
        expect(ui['configurationTlsTestActionItems']()[index]).toMatchObject({
          icon: 'error_outline', palette: 'red', disabled: true, progress: { state: 'error' }
        });
        expect(ui['configurationTlsTestActionItems']()[1 - index]?.disabled).toBe(false);
        await vi.advanceTimersByTimeAsync(1000);
        testTlsConfiguration.mockResolvedValueOnce({ phase: 'COMPLETED', message: 'tested' });
        const pending = ui.select(action);
        expect(ui['configurationTlsTestActionItems']()[index]?.progress?.state).toBe('loading');
        await pending;
        expect(ui['configurationTlsTestActionItems']()[index]).toMatchObject({
          icon: 'check_circle', palette: 'green', disabled: true, progress: { state: 'success' }
        });
        ui.workspace.setTlsConfiguration({ domain: 'app' + index + '.example.test' });
        expect(ui['configurationTlsTestActionItems']()[index]?.progress).toBeNull();
      }
    });
 });
});
function operatorConfiguration(): OperatorConfigurationDto {
  return {
    capability: 'AVAILABLE',
    unavailableReason: null,
    adminEmails: [],
    privacyContact: {
      configured: false,
      dataControllerName: '',
      privacyContactEmail: ''
    },
    socialLinks: [],
    branding: {
      productName: 'Templates',
      homeLabel: 'Your preferences come first',
      logoUrl: 'assets/logo/heart.webp',
      logoCharacterIndex: null,

      revision: 1
    },
    firebase: {
      projectId: '',
      authenticationCredentialConfigured: false,
      messagingCredentialConfigured: false,
      publicConfiguration: {
        revision: 0,
        apiKey: '',
        authDomain: '',
        projectId: '',
        storageBucket: '',
        messagingSenderId: '',
        appId: '',
        measurementId: null,
        vapidKey: null
      },
      active: false,
      readyToActivate: false,
      authenticationTestedAt: null,
      messagingTestedAt: null,
      activatedAt: null
    },
    updatedAt: '2026-07-28T18:00:00.000Z'
  };
}

function deploymentUpdate(availableVersion: string): OperatorDeploymentUpdateDto {
  return {
    currentVersion: '1.0.0',
    availableVersion,
    updateAvailable: true,
    lastCheckedAt: '2026-07-28T18:00:00.000Z',
    lastUpdatedAt: null,
    progress: {
      phase: 'IDLE',
      bytesDownloaded: 0,
      bytesTotal: 1024,
      percent: 0,
      message: null,
      updatedAt: '2026-07-28T18:00:00.000Z'
    }
  };
}
