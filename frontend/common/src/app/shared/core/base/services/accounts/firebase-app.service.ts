import { configuredApiBaseUrl } from '../../../../../../environments/api-base-url';
import { AppUtils } from '../../app-utils';
import { secureRandomUuid } from '../../../common/secure-random';
import { DestroyRef, Injectable, inject, signal } from '@platform/runtime';
import {
  deleteApp,
  getApps,
  initializeApp,
  type FirebaseApp,
  type FirebaseOptions
} from 'firebase/app';

import { environment } from '../../../../../../environments/environment';
import { APP_STORAGE_KEYS } from '../../../common/storage-scope';
import { SessionService } from './session.service';
import { FIREBASE_DEPLOYMENT } from '../../application-services';

export interface FirebaseConfigFile {
  revision: number;
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
  vapidKey: string;
}

export interface FirebaseAppRuntime {
  app: FirebaseApp;
  config: FirebaseConfigFile;
}

// Firebase exposes no public heartbeat policy. Keep this SDK-internal boundary
// local to the owned app; it must never change Auth persistence or validation.
interface FirebaseHeartbeatApp extends FirebaseApp {
  container?: {
    getProvider(name: 'heartbeat'): {
      getImmediate(options: { optional: true }): {
        getHeartbeatsHeader(): Promise<string>;
      } | null;
    };
  };
}

@Injectable({
  providedIn: 'root'
})
export class FirebaseAppService {
  private static readonly FIREBASE_CONFIG_PATH =
    '/deployment/configuration/firebase-config';
  private static readonly FIREBASE_APP_NAME =
    'myscoutee-deployment-runtime';
  private static readonly FIREBASE_CONFIG_TTL_MS = 30_000;
  private static readonly FIREBASE_CONFIG_TIMEOUT_MS = 10_000;

  private readonly destroyRef = inject(DestroyRef);
  private readonly sessionService = inject(SessionService);
  private readonly deploymentConfiguration = inject(FIREBASE_DEPLOYMENT);
  private runtime: (FirebaseAppRuntime & { fingerprint: string }) | null = null;
  private readonly activeRuntimeRef = signal<FirebaseAppRuntime | null>(null);
  private reconciliationPromise: Promise<FirebaseAppRuntime | null> | null = null;
  private lastSuccessfulConfigCheckAt = 0;
  private configRequestUnavailable = false;

  readonly activeRuntime = this.activeRuntimeRef.asReadonly();

  get configurationUnavailable(): boolean {
    return this.configRequestUnavailable;
  }

  constructor() {
    if (typeof window === 'undefined') {
      return;
    }
    const onStorage = (event: StorageEvent): void => {
      if (
        event.storageArea !== localStorage
        || event.key !== APP_STORAGE_KEYS.firebaseConfigurationInvalidation
        || event.newValue === null
      ) {
        return;
      }
      /*
       * A storage event can arrive while an older configuration fetch is
       * still in flight. Queue a forced reconciliation after that fetch so
       * another tab can never leave this tab on the superseded revision.
       */
      void this.enqueueReconciliation(true);
    };
    window.addEventListener('storage', onStorage);
    this.destroyRef.onDestroy(() =>
      window.removeEventListener('storage', onStorage)
    );
  }

  async ensureFirebaseApp(): Promise<FirebaseApp | null> {
    return (await this.ensureFirebaseRuntime())?.app ?? null;
  }

  async ensureFirebaseRuntime(): Promise<FirebaseAppRuntime | null> {
    if (typeof window === 'undefined') {
      return null;
    }
    if (this.reconciliationPromise) {
      return this.reconciliationPromise;
    }
    if (
      this.runtime
      && Date.now() - this.lastSuccessfulConfigCheckAt
        < FirebaseAppService.FIREBASE_CONFIG_TTL_MS
    ) {
      return this.runtime;
    }
    return this.enqueueReconciliation(false);
  }

  async refreshFirebaseApp(): Promise<FirebaseApp | null> {
    if (typeof window === 'undefined') {
      return null;
    }
    const runtime = await this.enqueueReconciliation(true);
    this.publishConfigurationInvalidation();
    return runtime?.app ?? null;
  }

  async loadFirebaseConfig(): Promise<FirebaseConfigFile | null> {
    this.configRequestUnavailable = false;
    if (
      typeof document === 'undefined'
      || this.sessionService.currentSession()?.kind === 'demo'
    ) {
      return null;
    }
    await this.deploymentConfiguration.initialize();
    // Activation requires messaging credentials as well as authentication.
    // Reuse the public startup configuration before requesting Firebase details.
    if (!this.deploymentConfiguration.firebaseMessagingConfigured()) {
      return null;
    }
    const apiBaseUrl = AppUtils.trimEndCharacters(configuredApiBaseUrl(environment.apiBaseUrl), "/");
    const configUrl = new URL(
      `${apiBaseUrl}${FirebaseAppService.FIREBASE_CONFIG_PATH}`,
      document.baseURI
    ).toString();
    const abortController = new AbortController();
    const timeout = setTimeout(
      () => abortController.abort(),
      FirebaseAppService.FIREBASE_CONFIG_TIMEOUT_MS
    );
    let responseReceived = false;
    try {
      const response = await fetch(configUrl, {
        cache: 'no-store',
        signal: abortController.signal
      });
      responseReceived = true;
      this.configRequestUnavailable = [502, 503, 504].includes(response.status);
      if (response.status === 204 || !response.ok) {
        return null;
      }
      const parsed = await response.json() as Partial<FirebaseConfigFile>;
      if (!this.isFirebaseConfigFile(parsed)) {
        return null;
      }
      return {
        revision: parsed.revision,
        apiKey: parsed.apiKey.trim(),
        authDomain: parsed.authDomain.trim(),
        projectId: parsed.projectId.trim(),
        storageBucket: parsed.storageBucket.trim(),
        messagingSenderId: parsed.messagingSenderId.trim(),
        appId: parsed.appId.trim(),
        ...(parsed.measurementId?.trim()
          ? { measurementId: parsed.measurementId.trim() }
          : {}),
        vapidKey: parsed.vapidKey.trim()
      };
    } catch {
      this.configRequestUnavailable = !responseReceived;
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private enqueueReconciliation(
    forceAfterCurrent: boolean
  ): Promise<FirebaseAppRuntime | null> {
    const previous = this.reconciliationPromise;
    let reconciliation: Promise<FirebaseAppRuntime | null>;
    const start = previous
      ? previous.then(() => this.reconcileFirebaseRuntime(forceAfterCurrent))
      : this.reconcileFirebaseRuntime(forceAfterCurrent);
    reconciliation = start
      .catch(async () => {
        await this.clearOwnedFirebaseApp();
        this.sessionService.setFirebaseRuntimeAvailable(false);
        return null;
      })
      .finally(() => {
        if (this.reconciliationPromise === reconciliation) {
          this.reconciliationPromise = null;
        }
      });
    this.reconciliationPromise = reconciliation;
    return reconciliation;
  }

  private async reconcileFirebaseRuntime(refreshConfiguration = false): Promise<FirebaseAppRuntime | null> {
    if (refreshConfiguration) {
      await this.deploymentConfiguration.reload();
    }
    const config = await this.loadFirebaseConfig();
    if (!config) {
      await this.clearOwnedFirebaseApp();
      this.sessionService.setFirebaseRuntimeAvailable(false);
      return null;
    }
    const fingerprint = this.firebaseConfigFingerprint(config);
    if (this.runtime?.fingerprint === fingerprint) {
      this.lastSuccessfulConfigCheckAt = Date.now();
      this.sessionService.setFirebaseRuntimeAvailable(true);
      return this.runtime;
    }
    await this.clearOwnedFirebaseApp();
    const firebaseOptions: FirebaseOptions = {
      apiKey: config.apiKey,
      authDomain: config.authDomain,
      projectId: config.projectId,
      ...(config.storageBucket
        ? { storageBucket: config.storageBucket }
        : {}),
      messagingSenderId: config.messagingSenderId,
      appId: config.appId,
      ...(config.measurementId
        ? { measurementId: config.measurementId }
        : {})
    };
    const app = initializeApp(
      firebaseOptions,
      FirebaseAppService.FIREBASE_APP_NAME
    );
    this.prepareHeartbeatInBackground(app);
    this.runtime = {
      app,
      config,
      fingerprint
    };
    this.lastSuccessfulConfigCheckAt = Date.now();
    this.activeRuntimeRef.set(this.runtime);
    this.sessionService.setFirebaseRuntimeAvailable(true);
    return this.runtime;
  }

  private prepareHeartbeatInBackground(app: FirebaseApp): void {
    const heartbeat = (app as FirebaseHeartbeatApp).container
      ?.getProvider('heartbeat').getImmediate({ optional: true });
    if (!heartbeat) {
      return;
    }

    const readHeader = heartbeat.getHeartbeatsHeader.bind(heartbeat);
    let preparedHeader = '';
    let reading = false;
    heartbeat.getHeartbeatsHeader = async () => {
      const header = preparedHeader;
      preparedHeader = '';
      if (!reading) {
        reading = true;
        // Auth awaits this optional telemetry header before issuing HTTP. Never
        // make authentication wait for heartbeat IndexedDB: send a prepared
        // header on the next SDK request, with at most one read in flight.
        void Promise.resolve().then(readHeader).then(value => {
          preparedHeader = value;
        }).catch(() => {
          // Telemetry storage failure must not become an authentication failure.
        }).finally(() => {
          reading = false;
        });
      }
      return header;
    };
  }

  private async clearOwnedFirebaseApp(): Promise<void> {
    const app = this.runtime?.app
      ?? getApps().find(candidate =>
        candidate.name === FirebaseAppService.FIREBASE_APP_NAME
      )
      ?? null;
    this.runtime = null;
    this.lastSuccessfulConfigCheckAt = 0;
    this.activeRuntimeRef.set(null);
    if (app) {
      try {
        await deleteApp(app);
      } catch {
        // A failed/deleted owned app must never remain cached.
      }
    }
  }

  private firebaseConfigFingerprint(config: FirebaseConfigFile): string {
    return JSON.stringify([
      config.revision,
      config.apiKey,
      config.authDomain,
      config.projectId,
      config.storageBucket,
      config.messagingSenderId,
      config.appId,
      config.measurementId ?? '',
      config.vapidKey
    ]);
  }

  private publishConfigurationInvalidation(): void {
    try {
      const nonce =
        typeof crypto !== 'undefined'
        && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${secureRandomUuid()}`;
      localStorage.setItem(
        APP_STORAGE_KEYS.firebaseConfigurationInvalidation,
        nonce
      );
    } catch {
      // TTL reconciliation still catches missed or unavailable storage events.
    }
  }

  private isFirebaseConfigFile(
    value: Partial<FirebaseConfigFile>
  ): value is FirebaseConfigFile {
    return (
      typeof value.revision === 'number'
      && Number.isSafeInteger(value.revision)
      && value.revision >= 0
      && typeof value.apiKey === 'string'
      && value.apiKey.trim().length > 0
      && typeof value.authDomain === 'string'
      && value.authDomain.trim().length > 0
      && typeof value.projectId === 'string'
      && value.projectId.trim().length > 0
      && typeof value.storageBucket === 'string'
      && typeof value.messagingSenderId === 'string'
      && value.messagingSenderId.trim().length > 0
      && typeof value.appId === 'string'
      && value.appId.trim().length > 0
      && (
        value.measurementId === undefined
        || typeof value.measurementId === 'string'
      )
      && typeof value.vapidKey === 'string'
      && value.vapidKey.trim().length > 0
    );
  }
}
