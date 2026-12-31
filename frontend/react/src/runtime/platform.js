import { requestWithAbort } from '@shared/core/http/request-lifecycle';
import { DOCUMENT, Injector } from './services.js';
import { HttpBackend, HttpClient } from './http.js';
import { Router } from './router.js';
import { environment } from '../../../common/src/environments/environment';
import { preloadAdapterMode, TRANSPORT_ADAPTERS } from '@shared/core/base/adapter-loaders';
import { ROUTE_CONFIG } from '@shared/core/base/config';
import { anonymousLanding, demoFailoverLocalUser } from '@shared/core/common/demo-failover';
import {
  ACTIVE_PROFILE, CALL_TRANSPORT, DEVICE_DATABASE, FIREBASE_DEPLOYMENT, LOCAL_DEPLOYMENT_READER,
  ROUTE_ADAPTERS, SESSION_KEYS
} from '@shared/core/base/application-services';
import { AppMemoryDb, LocalMemoryDb } from '@shared/core/common/app.db';
import { APP_STORAGE_KEYS } from '@shared/core/common/storage-scope';
import { APP_STATIC_DATA } from '@shared/core/common/app-static-data';
import { MYSCOUTEE_IMAGE_URLS } from '@shared/core/common/image-urls';
import { connectivityInterceptor } from '@shared/core/http/interceptors/platform/connectivity.interceptor';
import { sessionModeInterceptor } from '@shared/core/http/interceptors/accounts/session-mode.interceptor';
import { sessionAuthInterceptor } from '@shared/core/http/interceptors/accounts/session-auth.interceptor';
import { I18nService } from '@shared/core/base/services/localization/i18n.service';
import { SessionService } from '@shared/core/base/services/accounts/session.service';
import { UsersService } from '@shared/core/base/services/accounts/users.service';
import { AppLocationService } from '@shared/core/base/services/accounts/app-location.service';
import { DeviceRegistrationsService } from '@shared/core/base/services/accounts/device-registrations.service';
import { FirebaseAppService } from '@shared/core/base/services/accounts/firebase-app.service';
import { FirebaseMessagingService } from '@shared/core/base/services/notifications/firebase-messaging.service';
import { MediaService } from '@shared/core/base/services/media/media.service';
import { HelpCenterService } from '@shared/core/base/services/help/help-center.service';
import { ExplanationGuideService } from '@shared/core/base/services/help/explanation-guide.service';
import { LANDING_EXPLANATION_GUIDE } from '@shared/core/base/services/help/landing-explanation-guide';
import { PrivacyPolicyService } from '@shared/core/base/services/help/privacy-policy.service';
import { OfflineCacheService } from '@shared/core/base/services/platform/offline-cache.service';
import { RouteDelayService } from '@shared/core/base/services/platform/route-delay.service';
import { DeploymentConfigurationService } from '@shared/core/base/services/platform/deployment-configuration.service';
import { PwaService } from '@shared/core/base/services/platform/pwa.service';
import { ContactChatAccessStore } from '@shared/ui/context/stores/chat/contact-chat-access.store';
import { ChatsService } from '@shared/core/base/services/chat/chats.service';
import { ChatCallService } from '@shared/core/base/services/chat/chat-call.service';
import { IntegrationService } from '@shared/core/base/services/integrations/integration.service';
import { NotificationsService } from '@shared/core/base/services/notifications/notifications.service';
import { OperatorEmailService } from '@shared/core/base/services/email/operator-email.service';
import { IntegrationSettingsStore } from '@shared/ui/context/stores/profile/integration-settings.store';
import { UserProfileStore } from '@shared/ui/context/stores/profile/user-profile.store';
import { NotificationCenterStore } from '@shared/ui/context/stores/notification/notification-center.store';
import { OperatorWorkspaceStore } from '@shared/ui/context/stores/operator/operator-workspace.store';
import { AppSetupStore } from '@shared/ui/context/stores/app/app-setup.store';
import { AppRuntimeStore } from '@shared/ui/context/stores/app/app-runtime.store';
import { myScouteeGuideOptions } from '@shared/ui/components/explanation-popup/guide-options';
import { SETUP_LAUNCHER, myScouteeTourDialogOptions } from '@shared/ui/components/explanation-popup/guide-dialog-options';

const tokens = {
  router: Router, session: SessionService, users: UsersService, profiles: UserProfileStore,
  integrations: IntegrationService, integrationSettings: IntegrationSettingsStore, operator: OperatorWorkspaceStore,
  email: OperatorEmailService, chats: ChatsService, chatAccess: ContactChatAccessStore, calls: ChatCallService, notifications: NotificationsService,
  notificationCenter: NotificationCenterStore, media: MediaService, i18n: I18nService,
  deployment: DeploymentConfigurationService, firebaseMessaging: FirebaseMessagingService, firebase: FirebaseAppService,
  devices: DeviceRegistrationsService, privacy: PrivacyPolicyService, help: HelpCenterService, pwa: PwaService,
  location: AppLocationService, runtime: AppRuntimeStore, delay: RouteDelayService, http: HttpClient, offlineCache: OfflineCacheService,
  db: LocalMemoryDb, setup: AppSetupStore, guide: ExplanationGuideService, landingGuide: LANDING_EXPLANATION_GUIDE
};

export function configureServices(scope) {
  const get = type => scope.get(type);
  scope.values.set(DOCUMENT, document);
  for (const [key, provider] of [
    [SESSION_KEYS, AppMemoryDb], [DEVICE_DATABASE, LocalMemoryDb], [ROUTE_ADAPTERS, TRANSPORT_ADAPTERS],
    [ACTIVE_PROFILE, UserProfileStore], [FIREBASE_DEPLOYMENT, DeploymentConfigurationService],
    [CALL_TRANSPORT, ChatsService], [SETUP_LAUNCHER, AppSetupStore]
  ]) scope.factories.set(key, () => get(provider));
  scope.factories.set(LOCAL_DEPLOYMENT_READER, () => async () => {
    const { LocalDeploymentConfigurationRepository } = await import('@shared/core/local/source/repositories/platform/deployment-configuration.repository');
    return get(LocalDeploymentConfigurationRepository).readPublicConfiguration();
  });
  const guide = options => new ExplanationGuideService(myScouteeGuideOptions({
    ...options,
    loadState: (context, language) => get(HelpCenterService).loadExplanationState(context, language)
  }, APP_STATIC_DATA.explainableSurfaces));
  scope.factories.set(ExplanationGuideService, () => guide({ storageKey: APP_STORAGE_KEYS.explanationGuideEnabled }));
  scope.factories.set(LANDING_EXPLANATION_GUIDE, () => guide({ dismissalScope: 'visit' }));
  const handle = [connectivityInterceptor, sessionModeInterceptor, sessionAuthInterceptor].reduceRight(
    (next, interceptor) => request => scope.run(() => interceptor(request, next)),
    request => get(HttpBackend).handle(request));
  scope.values.set(HttpClient, new HttpClient({ handle }));
}

export function createServices() {
  const scope = new Injector();
  configureServices(scope);
  const get = type => scope.get(type);
  const services = {
    prepareWorkspace: () => preloadAdapterMode(environment.activitiesDataSource),
    imageUrls: MYSCOUTEE_IMAGE_URLS,
    keys: APP_STORAGE_KEYS,
    tourOptions: scope.run(myScouteeTourDialogOptions),
    isLocalRouteEnabled: path => services.users.isLocalRouteEnabled(path),
    async request(path, params, signal) {
      return requestWithAbort(services.http.get(environment.apiBaseUrl.replace(/\/$/, '') + path, { params }), signal);
    },
    async operatorControls() {
      const { OperatorConfigurationControls } = await import('../../../common/src/app/operator/components/operator-configuration-controls');
      return scope.run(() => Object.assign(new OperatorConfigurationControls(), { workspace: services.operator }));
    },
    async prepareContent() {
      const { SeedStaticContentService } = await import('@shared/core/local/seed/services/platform/static-content.service');
      await services.db.whenReady();
      await get(SeedStaticContentService).ensureReady();
    },
    async seedDemo(mode = 'union', userId, onProgress) {
      if (!services.users.localModeEnabled) return;
      const { SeedDemoBootstrapService } = await import('@shared/core/local/seed/services/platform/demo-bootstrap.service');
      const seed = get(SeedDemoBootstrapService);
      if (userId) await seed.ensureUserReady(userId, mode, onProgress);
      else await seed.ensureDemoSelectorReady(mode, onProgress);
    },
    destroy: () => scope.destroy()
  };
  for (const [key, token] of Object.entries(tokens)) {
    Object.defineProperty(services, key, { enumerable: true, get: () => get(token) });
  }
  // Existing bootstrap passes the scoped injector to the extension.
  Object.defineProperty(scope, 'db', { get: () => services.db });
  return services;
}

export async function initialize() {
  const modes = new Set([environment.activitiesDataSource]);
  for (const route of ROUTE_CONFIG.entries) {
    if (route.mode) modes.add(route.mode);
    else if (route.http) modes.add('http');
  }
  const phase = environment.activitiesDataSource === 'http' && anonymousLanding() ? 'entry' : 'workspace';
  await Promise.all([...modes].map(mode => preloadAdapterMode(mode, phase)));
  const services = createServices();
  try {
    // Branding can arrive after the landing page. Firebase messaging observes
    // the deployment signal and sign-in awaits its own runtime readiness.
    const ready = Promise.all([services.session.ensureSession(), services.i18n.initialize()]);
    void services.deployment.initialize().catch(console.error);
    await ready;
    if (environment.activitiesDataSource === 'local') await services.prepareContent();
    const localUser = demoFailoverLocalUser();
    if (localUser) await services.seedDemo('member', localUser);
    services.location.initialize();
    services.firebaseMessaging.initialize();
    void services.pwa.initialize().catch(console.error);
    return services;
  } catch (error) {
    services.destroy();
    throw error;
  }
}
