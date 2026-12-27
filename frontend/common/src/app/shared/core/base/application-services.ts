import type { DeploymentConfigurationServiceContract } from '../contracts/platform/deployment-configuration.interface';
import { InjectionToken } from '@platform/runtime';
import type { AppMemoryDb, LocalMemoryDb } from '../common/app.db';
import type { AdapterInstance } from './adapter-loaders';
import type { SharedAdapterKey } from './adapter-registry';
import type { DeploymentConfigurationService } from './services/platform/deployment-configuration.service';
import type { UserProfileStore } from '../../ui/context/stores/profile/user-profile.store';
import type { ChatsService } from './services/chat/chats.service';

export const SESSION_KEYS = new InjectionToken<Pick<AppMemoryDb,
  'readIndexedDbTableEntry' | 'updateIndexedDbTableEntry'>>('Session key storage');
export const DEVICE_DATABASE = new InjectionToken<LocalMemoryDb>('Device storage');
export const ROUTE_ADAPTERS = new InjectionToken<{
  reference<K extends SharedAdapterKey>(key: K): AdapterInstance<K>;
}>('Shared route adapters');
export const FIREBASE_DEPLOYMENT = new InjectionToken<Pick<DeploymentConfigurationService,
  'initialize' | 'reload' | 'branding' | 'privacyContact' | 'firebaseMessagingConfigured'>>('Firebase deployment');
export const ACTIVE_PROFILE = new InjectionToken<Pick<UserProfileStore,
  'activeUserId' | 'getUserProfile' | 'activeNotificationDevices' | 'activeUserProfile' | 'patchUserActivityCounters' | 'patchUserNotificationPreferences'>>('Active profile');
export const CALL_TRANSPORT = new InjectionToken<Pick<ChatsService,
  'chatCallsSupported' | 'sendChatCall' | 'watchChatEvents'>>('Chat calls');
export const LOCAL_DEPLOYMENT_READER =
  new InjectionToken<DeploymentConfigurationServiceContract['loadBranding']>('Local deployment configuration');
