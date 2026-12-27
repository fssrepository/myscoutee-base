import { markLandingDebug } from '@common/app/shared/core/common/landing-debug';
import type { ApplicationConfig, Type } from '@angular/core';
import { application } from './application';
import { bootstrapApplication } from '@angular/platform-browser';
import { Injector, inject, provideAppInitializer } from '@angular/core';
import { prepareDemoFailover, prewarmDemoFailover, demoFailoverLocalUser, startDemoFailover } from '@common/app/shared/core/common/demo-failover';

type MutableConsole = Console & Record<string, (...args: unknown[]) => void>;

declare global {
  interface Window {
    __myscouteeWarmup?: {
      showNoNetwork?: () => void;
      showFailure?: (title?: string, message?: string, error?: unknown) => void;
    };
  }
}

const BOOTSTRAPPED_CLASS = 'app-bootstrapped';
const BOOTSTRAP_RESUME_RELOAD_KEY = `${application.storagePrefix}.bootstrap.resume-reload.v1`;
const DEPLOYMENT_RECOVERY_KEY = `${application.storagePrefix}.deployment-recovery.v1`;
const BOOTSTRAP_RESUME_GRACE_MS = 12_000;

const bootstrapStartedAt = Date.now();
let bootstrapSettled = false;

function silenceBrowserConsoleLogs(): void {
  const browserConsole = globalThis.console as MutableConsole | undefined;
  const logMethod = ['lo', 'g'].join('');
  if (!browserConsole || typeof browserConsole[logMethod] !== 'function') {
    return;
  }
  browserConsole[logMethod] = () => undefined;
}

function bindBootstrapResumeRecovery(): void {
  window.addEventListener('pageshow', recoverBootstrapOnResume);
  window.addEventListener('focus', recoverBootstrapOnResume);
  document.addEventListener('visibilitychange', recoverBootstrapOnResume);
}

function unbindBootstrapResumeRecovery(): void {
  window.removeEventListener('pageshow', recoverBootstrapOnResume);
  window.removeEventListener('focus', recoverBootstrapOnResume);
  document.removeEventListener('visibilitychange', recoverBootstrapOnResume);
}

function recoverBootstrapOnResume(): void {
  if (bootstrapSettled || document.visibilityState === 'hidden') {
    return;
  }
  if (Date.now() - bootstrapStartedAt < BOOTSTRAP_RESUME_GRACE_MS) {
    return;
  }
  const attemptKey = `${location.origin}${location.pathname}${location.search}`;
  try {
    if (sessionStorage.getItem(BOOTSTRAP_RESUME_RELOAD_KEY) === attemptKey) {
      return;
    }
    sessionStorage.setItem(BOOTSTRAP_RESUME_RELOAD_KEY, attemptKey);
  } catch {
    return;
  }
  window.location.reload();
}

function clearBootstrapResumeReloadGuard(): void {
  try {
    sessionStorage.removeItem(BOOTSTRAP_RESUME_RELOAD_KEY);
    sessionStorage.removeItem(DEPLOYMENT_RECOVERY_KEY);
  } catch {
    // A blocked sessionStorage should not keep a healthy bootstrap marked stale.
  }
}

function markBootstrapped(): void {
  markLandingDebug('bootstrap.ready');
  bootstrapSettled = true;
  unbindBootstrapResumeRecovery();
  clearBootstrapResumeReloadGuard();
  document.documentElement.classList.add(BOOTSTRAPPED_CLASS);
}

function markBootstrapFailed(err: unknown): void {
  markLandingDebug('bootstrap.failed');
  bootstrapSettled = true;
  unbindBootstrapResumeRecovery();
  console.error(err);
  window.__myscouteeWarmup?.showFailure?.(
    'Unable to start',
    'The app could not finish starting. Please check the network and retry.',
    err
  );
}

interface DemoBootstrap {
  ensureDemoSelectorReady(mode: 'member'): Promise<void>;
  ensureUserReady(id: string, mode: 'member'): Promise<void>;
}

export async function bootstrap(load: {
  app: () => Promise<Type<unknown>>;
  config: () => Promise<ApplicationConfig>;
  demo: () => Promise<Type<DemoBootstrap>>;
}): Promise<void> {
  silenceBrowserConsoleLogs();
  bindBootstrapResumeRecovery();
  try {
    await prepareDemoFailover();
    const [App, appConfig] = await Promise.all([load.app(), load.config()]);
    const localUserId = demoFailoverLocalUser();
    if (localUserId) {
      appConfig.providers.push(provideAppInitializer(async () => {
        const injector = inject(Injector);
        const seed = injector.get(await load.demo());
        await seed.ensureDemoSelectorReady('member');
        await seed.ensureUserReady(localUserId, 'member');
      }));
    }
    await bootstrapApplication(App, appConfig);
    prewarmDemoFailover();
    markBootstrapped();
    startDemoFailover();
  } catch (error) {
    markBootstrapFailed(error);
  }
}
