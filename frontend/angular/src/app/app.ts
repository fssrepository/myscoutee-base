import { application } from '../application';
import { NgComponentOutlet } from '@angular/common';
import { RouterOutlet } from '@angular/router';
import { HomeHeaderComponent } from './home/components/home-header/home-header.component';
import { AppMenuComponent, DialogComponent } from '@fssrepository/myscoutee-components';

import { markLandingDebug } from '@common/app/shared/core/common/landing-debug';
import { ChangeDetectorRef, Component, ChangeDetectionStrategy, InjectionToken, Type, signal, ErrorHandler, HostListener, OnDestroy, OnInit, computed, inject } from '@angular/core';
import {
  NavigationCancel,
  NavigationCancellationCode,
  NavigationEnd,
  NavigationError,
  NavigationStart,
  Router
} from '@angular/router';
import { Subscription } from 'rxjs';
import { PwaService } from '@common/app/shared/core/base/services/platform/pwa.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { AppLocationService } from '@common/app/shared/core/base/services/accounts/app-location.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { type AppMenuItem } from '@fssrepository/myscoutee-components';

import { OfflineCacheService } from '@common/app/shared/core/base/services/platform/offline-cache.service';

import { DemoBootstrapSelectorStore } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { AppUtils } from '@common/app/shared/core/base/app-utils';


export const SHELL_EXTENSIONS = new InjectionToken<{
  loadSideMenu: () => Promise<Type<unknown>>;
  overlays: Type<unknown>;
}>('Shell extensions');

@Component({
  selector: 'app-root',
  imports: [
    RouterOutlet,
    NgComponentOutlet,
    HomeHeaderComponent,
    AppMenuComponent,
    DialogComponent
  ],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './app.scss'
})
export class App implements OnInit, OnDestroy {
  protected readonly extensions = inject(SHELL_EXTENSIONS, { optional: true });
  protected readonly sideMenuComponent = signal<Type<unknown> | null>(null);
  protected avatarLoadStartedAt = 0;
  private loadingSideMenu = false;
  private readonly offlineCache = inject(OfflineCacheService);
  private readonly appLocationService = inject(AppLocationService);
  private readonly deploymentConfiguration = inject(DeploymentConfigurationService);
  protected readonly deploymentBranding = this.deploymentConfiguration.branding;
  private static readonly ROUTE_WARMUP_WATCHDOG_DELAY_MS = 6000;
  private static readonly MOBILE_RESUME_RECOVERY_DELAY_MS = 280;
  private static readonly ACTION_WAVE_TARGET_SELECTOR = [
    'button[class*="close" i]',
    'button[class*="back" i]',
    'button[aria-label*="close" i]',
    'button[aria-label*="back" i]',
    'button[aria-label*="cancel" i]',
    'button[aria-label*="dismiss" i]',
    'button[aria-label*="bezár" i]',
    'button[aria-label*="vissza" i]',
    'button[aria-label*="mégsem" i]',
    'button[title*="close" i]',
    'button[title*="cancel" i]',
    'button[data-close-action="true"]',
    'button[data-action-wave="true"]'
  ].join(',');
  private static readonly ACTION_WAVE_DURATION_MS = 520;
  private readonly demoSelectorStore = inject(DemoBootstrapSelectorStore);
  protected readonly demoBootstrapSelector = this.demoSelectorStore.demoBootstrapSelector;
  protected readonly demoBootstrapSelectorComponent = this.demoSelectorStore.demoBootstrapSelectorComponent;
  private readonly router = inject(Router);
  private readonly sessionService = inject(SessionService);

  protected readonly changeDetectorRef = inject(ChangeDetectorRef);
  private readonly pwaService = inject(PwaService);
  private readonly i18nService = inject(I18nService);

  protected readonly initializationErrors = inject(ErrorHandler);
  private routerEventsSubscription!: Subscription;
  private routeWarmupHideTimer: ReturnType<typeof setTimeout> | null = null;
  private routeWarmupWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private mobileResumeRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private initialLandingWarmupPending = false;
  protected showSideMenu = false;
  protected routeWarmupVisible = false;
  protected gameStartupVisible = false;
  protected readonly loadingAvatarItems = computed<readonly AppMenuItem[]>(() => {
    const session = this.sessionService.currentSession();
    const userId = session?.kind === 'authenticated' ? session.profile.id : session?.kind === 'demo' ? session.userId : '';
    const cached = userId ? this.offlineCache.readUser(userId)?.user : null;
    // A saved login is not a restored media cookie. Before the guard completes,
    // use image bytes from this session instead of requesting a private URL.
    const imageUrl = session?.kind === 'authenticated'
      ? session.avatarImageDataUrl
      : cached?.id === userId ? AppUtils.firstImageUrl(cached.images) : '';
    // Display-only preview; cached identity never enables actions or skips guards.
    return [{
      id: 'navigator-avatar', kind: 'action', layout: 'image', palette: 'neutral',
      imageUrl: AppUtils.mediaImageVariantUrl(imageUrl, 'small'),
      icon: 'schedule', disabled: true, ariaLabel: 'loading.profile', imageAlt: 'loading.profile',
      progress: { state: 'loading', shape: 'circle', durationMs: 3000 }
    }];
  });

  constructor() {
    const initialRouteUrl = this.resolveInitialRouteUrl();
    this.syncSideMenuVisibility(initialRouteUrl);
    // Bootstrap can finish before the initial page is ready. Keep the loading
    // surface until the outlet activates, including a fresh unsigned visit.
    this.initialLandingWarmupPending = true;
    this.routeWarmupVisible = this.initialLandingWarmupPending;
    this.syncGameStartup(initialRouteUrl);
    this.scheduleRouteWarmupWatchdog();
    this.routerEventsSubscription = this.router.events.subscribe(event => {
      if (event instanceof NavigationStart) {
        // Keep the current page shell until guards and lazy loading commit
        // the destination. NavigationStart can still cancel or redirect.
        if (this.initialLandingWarmupPending) {
          this.syncGameStartup(event.url);
          this.showRouteWarmup();
        } else if (this.router.getCurrentNavigation()?.extras?.state?.['avatarLoading'] === true) {
          this.syncGameStartup(event.url, true);
          this.changeDetectorRef.detectChanges();
        } else {
          this.hideRouteWarmup(0);
        }
        return;
      }

      if (event instanceof NavigationEnd) {
        this.syncSideMenuVisibility(event.urlAfterRedirects);
        this.completeInitialLandingWarmup();
        return;
      }

      if (event instanceof NavigationCancel || event instanceof NavigationError) {
        // Redirects continue startup; the destination's guards and lazy page
        // have not finished yet, so there is still no page to uncover.
        if (event instanceof NavigationCancel && (
          event.code === NavigationCancellationCode.Redirect
          || event.code === NavigationCancellationCode.SupersededByNewNavigation
        )) {
          return;
        }
        this.completeInitialLandingWarmup(0);
      }
    });
  }

  ngOnInit(): void {
    this.appLocationService.initialize();
    void Promise.all([
      this.i18nService.initialize(),
      this.deploymentConfiguration.initialize(),
      this.pwaService.initialize()
    ]).catch(error => this.initializationErrors.handleError(error));
  }

  ngOnDestroy(): void {
    this.clearRouteWarmupHideTimer();
    this.clearRouteWarmupWatchdogTimer();
    this.clearMobileResumeRecoveryTimer();
    this.routerEventsSubscription.unsubscribe();
  }

  @HostListener('window:pageshow')
  protected onPageShow(): void {
    this.scheduleMobileResumeRecovery();
  }

  @HostListener('window:focus')
  protected onWindowFocus(): void {
    this.scheduleMobileResumeRecovery();
  }

  @HostListener('document:visibilitychange')
  protected onDocumentVisibilityChange(): void {
    this.scheduleMobileResumeRecovery();
  }

  @HostListener('document:pointerdown', ['$event'])
  protected onDocumentPointerDown(event: PointerEvent): void {
    this.showActionWave(event);
  }
  protected syncSideMenuVisibility(url: string): void {
    this.showSideMenu = this.shouldShowSideMenu(url);
    if (this.showSideMenu && this.extensions) {
      this.avatarLoadStartedAt ||= Date.now();
      if (!this.sideMenuComponent() && !this.loadingSideMenu) {
        this.loadingSideMenu = true;
        void this.extensions.loadSideMenu()
          .then(component => this.sideMenuComponent.set(component))
          .catch(error => this.initializationErrors.handleError(error))
          .finally(() => this.loadingSideMenu = false);
      }
    } else if (!this.gameStartupVisible) {
      this.avatarLoadStartedAt = 0;
    }
    this.changeDetectorRef.markForCheck();
  }

  private showActionWave(event: PointerEvent): void {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>(App.ACTION_WAVE_TARGET_SELECTOR);
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') {
      return;
    }
    if (button.querySelector('.navigator-action-ripple, .mat-ripple, .mat-mdc-button-persistent-ripple')) {
      return;
    }
    const surface = button.querySelector<HTMLElement>('[data-action-wave-surface="true"]')
      ?? button;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }
    const size = Math.max(rect.width, rect.height) * 2.4;
    const ripple = document.createElement('span');
    ripple.className = 'app-global-action-wave';
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size}px`;
    ripple.style.left = `${event.clientX - rect.left - size / 2}px`;
    ripple.style.top = `${event.clientY - rect.top - size / 2}px`;
    surface.appendChild(ripple);
    setTimeout(() => ripple.remove(), App.ACTION_WAVE_DURATION_MS);
  }

  private shouldShowSideMenu(url: string): boolean {
    const normalizedPath = (url || '/').split(/[?#]/)[0].trim() || '/';
    return normalizedPath !== '/'
      && !application.landingLanguage?.(normalizedPath)
      && !normalizedPath.startsWith('/entry')
      && !normalizedPath.startsWith('/admin/help');
  }

  protected onRouteActivated(): void {
    // Match the shell in the same render that inserts the destination page,
    // without waiting for another change-detection turn after NavigationEnd.
    const destination = this.router.getCurrentNavigation()?.finalUrl?.toString();
    if (destination) this.syncSideMenuVisibility(destination);
    if (this.gameStartupVisible && this.showSideMenu) {
      this.demoSelectorStore.closeDemoBootstrapSelector();
    }
    // The protected outlet has activated. The real header now takes over from
    // the public loading shell; profile/card loaders belong to the page.
    this.completeInitialLandingWarmup(0);
    this.changeDetectorRef.detectChanges();
  }

  protected syncGameStartup(url: string, avatarLoading = false): void {
    const path = url.split(/[?#]/)[0].replace(/\/$/, '') || '/';
    const session = this.sessionService.currentSession();
    this.gameStartupVisible = (this.initialLandingWarmupPending || avatarLoading)
      && Boolean(session)
      && (path === '/' || path === '/game' || path === '/home');
    if (this.gameStartupVisible && this.extensions) this.avatarLoadStartedAt ||= Date.now();
    this.changeDetectorRef.markForCheck();
  }

  private completeWarmupIfNavigationSettled(): void {
    if (this.routeWarmupVisible && this.router.navigated && !this.router.getCurrentNavigation()) {
      this.completeInitialLandingWarmup();
    }
  }

  private showRouteWarmup(): void {
    this.clearRouteWarmupHideTimer();
    this.routeWarmupVisible = true;
    this.scheduleRouteWarmupWatchdog();
  }

  protected completeInitialLandingWarmup(delayMs = 120): void {
    if (!this.showSideMenu) this.avatarLoadStartedAt = 0;
    this.initialLandingWarmupPending = false;
    this.gameStartupVisible = false;
    this.hideRouteWarmup(delayMs);
  }

  private hideRouteWarmup(delayMs = 120): void {
    this.clearRouteWarmupHideTimer();
    this.clearRouteWarmupWatchdogTimer();
    if (delayMs <= 0) {
      this.routeWarmupVisible = false;
      this.changeDetectorRef.detectChanges();
      markLandingDebug('route.ready');
      return;
    }
    this.routeWarmupHideTimer = setTimeout(() => {
      this.routeWarmupVisible = false;
      this.routeWarmupHideTimer = null;
      this.changeDetectorRef.detectChanges();
      markLandingDebug('route.ready');
    }, delayMs);
  }

  private clearRouteWarmupHideTimer(): void {
    if (!this.routeWarmupHideTimer) {
      return;
    }
    clearTimeout(this.routeWarmupHideTimer);
    this.routeWarmupHideTimer = null;
  }

  private scheduleRouteWarmupWatchdog(): void {
    this.clearRouteWarmupWatchdogTimer();
    this.routeWarmupWatchdogTimer = setTimeout(() => {
      this.routeWarmupWatchdogTimer = null;
      this.completeWarmupIfNavigationSettled();
    }, App.ROUTE_WARMUP_WATCHDOG_DELAY_MS);
  }

  private clearRouteWarmupWatchdogTimer(): void {
    if (!this.routeWarmupWatchdogTimer) {
      return;
    }
    clearTimeout(this.routeWarmupWatchdogTimer);
    this.routeWarmupWatchdogTimer = null;
  }

  private scheduleMobileResumeRecovery(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }
    this.clearMobileResumeRecoveryTimer();
    this.mobileResumeRecoveryTimer = setTimeout(() => {
      this.mobileResumeRecoveryTimer = null;
      this.recoverAfterMobileResume();
    }, App.MOBILE_RESUME_RECOVERY_DELAY_MS);
  }

  private recoverAfterMobileResume(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }
    this.syncSideMenuVisibility(this.resolveInitialRouteUrl());
    this.completeWarmupIfNavigationSettled();
  }

  private clearMobileResumeRecoveryTimer(): void {
    if (!this.mobileResumeRecoveryTimer) {
      return;
    }
    clearTimeout(this.mobileResumeRecoveryTimer);
    this.mobileResumeRecoveryTimer = null;
  }

  private resolveInitialRouteUrl(): string {
    if (typeof window === 'undefined') {
      return this.router.url || '/';
    }
    const routePath = this.stripBasePath(window.location.pathname);
    return `${routePath}${window.location.search}${window.location.hash}`;
  }

  private stripBasePath(pathname: string): string {
    const normalizedPathname = pathname.startsWith('/') ? pathname : `/${pathname}`;
    const baseHref = document.querySelector('base')?.getAttribute('href') ?? '/';
    try {
      const basePath = new URL(baseHref, window.location.origin).pathname;
      if (basePath !== '/' && normalizedPathname.startsWith(basePath)) {
        return `/${normalizedPathname.slice(basePath.length)}`.replace('//', '/');
      }
    } catch {
      return normalizedPathname;
    }
    return normalizedPathname;
  }
}
