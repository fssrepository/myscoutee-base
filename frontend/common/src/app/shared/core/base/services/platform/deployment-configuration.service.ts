import { ROUTE_ADAPTERS } from '../../application-services';
import { DOCUMENT } from '@platform/document';
import { Injectable, OnDestroy, inject, signal } from '@platform/runtime';
import { takeUntilDestroyed } from '@platform/lifecycle';
import { NavigationEnd, Router } from '@platform/router';

import { type UiBranding as DeploymentBrandingDto } from '@fssrepository/myscoutee-components';
import { DEFAULT_DEPLOYMENT_BRANDING, DEFAULT_DEPLOYMENT_PRIVACY_CONTACT, DEFAULT_DEPLOYMENT_SOCIAL_LINKS, type DeploymentConfigurationDto, type DeploymentPrivacyContactDto, type DeploymentConfigurationServiceContract, type DeploymentSocialLinkDto } from '../../../contracts/platform/deployment-configuration.interface';
import { OperatorConfigurationMapper } from '../../mappers/operator/operator-configuration.mapper';
import { BaseRouteModeService } from './base-route-mode.service';

const DEPLOYMENT_CONFIGURATION_ROUTE = '/deployment/configuration';

@Injectable({
  providedIn: 'root'
})
export class DeploymentConfigurationService
  extends BaseRouteModeService
  implements OnDestroy {
  private readonly transportAdapters = inject(ROUTE_ADAPTERS);

  private readonly documentRef = inject(DOCUMENT);
  private readonly router = inject(Router);
  private pagePath = this.documentRef.querySelector<HTMLLinkElement>('link[rel="canonical"][data-page]')?.dataset['page'];
  private readonly localService = this.transportAdapters.reference('LocalDeploymentConfigurationService');
  private readonly httpService = this.transportAdapters.reference('HttpDeploymentConfigurationService');
  private readonly brandingRef = signal<DeploymentBrandingDto>(
    structuredClone(DEFAULT_DEPLOYMENT_BRANDING)
  );
  private readonly socialLinksRef = signal<readonly DeploymentSocialLinkDto[]>(
    structuredClone(DEFAULT_DEPLOYMENT_SOCIAL_LINKS)
  );
  private readonly privacyContactRef = signal<DeploymentPrivacyContactDto>(
    structuredClone(DEFAULT_DEPLOYMENT_PRIVACY_CONTACT)
  );
  private readonly firebaseMessagingConfiguredRef = signal(false);
  private readonly loadingRef = signal(false);
  private loadPromise: Promise<DeploymentBrandingDto> | null = null;
  private manifestObjectUrl: string | null = null;

  readonly branding = this.brandingRef.asReadonly();
  readonly socialLinks = this.socialLinksRef.asReadonly();
  readonly privacyContact = this.privacyContactRef.asReadonly();
  readonly firebaseMessagingConfigured = this.firebaseMessagingConfiguredRef.asReadonly();
  readonly loading = this.loadingRef.asReadonly();

  constructor() {
    super();
    if (!this.pagePath) this.applyDocumentUrl(this.router.url);
    this.router.events.pipe(takeUntilDestroyed()).subscribe(event => {
      if (event instanceof NavigationEnd) {
        this.applyDocumentUrl(event.urlAfterRedirects);
      }
    });
  }

  ngOnDestroy(): void {
    this.revokeManifestObjectUrl();
  }

  initialize(): Promise<DeploymentBrandingDto> {
    return this.load();
  }

  async reload(): Promise<DeploymentBrandingDto> {
    this.loadPromise = null;
    return this.load();
  }

  applyBranding(value: DeploymentBrandingDto): DeploymentBrandingDto {
    const branding = this.normalize(value);
    this.brandingRef.set(branding);
    this.applyDocumentBranding(branding);
    return structuredClone(branding);
  }

  applySocialLinks(
    value: readonly DeploymentSocialLinkDto[]
  ): readonly DeploymentSocialLinkDto[] {
    const socialLinks = OperatorConfigurationMapper.socialLinks(value);
    this.socialLinksRef.set(socialLinks);
    return structuredClone(socialLinks);
  }

  applyPrivacyContact(
    value: DeploymentPrivacyContactDto
  ): DeploymentPrivacyContactDto {
    const privacyContact =
      OperatorConfigurationMapper.privacyContact(value);
    this.privacyContactRef.set(privacyContact);
    return structuredClone(privacyContact);
  }

  private async load(): Promise<DeploymentBrandingDto> {
    if (!this.loadPromise) {
      this.loadingRef.set(true);
      this.loadPromise = this.configurationService()
        .loadBranding()
        .then(value => this.applyConfiguration(value), () => {
          // An unavailable startup response is not an empty saved configuration.
          // Keep the last value and allow the next ordinary load to try again.
          this.loadPromise = null;
          return this.brandingRef();
        })
        .finally(() => {
          this.loadingRef.set(false);
        });
    }
    return structuredClone(await this.loadPromise);
  }

  protected applyConfiguration(
    value: DeploymentConfigurationDto
  ): DeploymentBrandingDto {
    this.applySocialLinks(value.socialLinks);
    this.applyPrivacyContact(value.privacyContact);
    this.firebaseMessagingConfiguredRef.set(value.firebaseMessagingConfigured === true);
    return this.applyBranding(value);
  }

  private configurationService(): DeploymentConfigurationServiceContract {
    return this.resolveRouteService(
      DEPLOYMENT_CONFIGURATION_ROUTE,
      this.localService,
      this.httpService
    );
  }

  private normalize(value: DeploymentBrandingDto): DeploymentBrandingDto {
    const productName = `${value?.productName ?? ''}`.trim().slice(0, 80);
    const homeLabel = `${value?.homeLabel ?? ''}`.trim().slice(0, 120);
    const logoCharacterIndex = this.logoCharacterIndex(
      value?.logoCharacterIndex,
      productName
    );
    return {
      productName,
      homeLabel,
      logoUrl: this.safeLogoUrl(value?.logoUrl),
      logoCharacterIndex,

      revision: Math.max(0, Math.trunc(Number(value?.revision) || 0))
    };
  }

  private logoCharacterIndex(
    value: number | null | undefined,
    productName: string
  ): number | null {
    if (value === null || value === undefined) {
      return null;
    }
    const characterCount = Array.from(productName).length;
    if (!Number.isInteger(value) || value < -1 || value >= characterCount) {
      throw new Error('deployment.configuration.branding.logo.character.index.invalid');
    }
    return value;
  }

  private safeLogoUrl(value: string | null | undefined): string {
    const normalized = `${value ?? ''}`.trim();
    if (!normalized) {
      return '';
    }
    if (
      normalized.startsWith('assets/')
      || normalized.startsWith('/')
      || /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(normalized)
    ) {
      return normalized;
    }
    try {
      const url = new URL(normalized);
      return url.protocol === 'https:' && !url.username && !url.password
        ? url.toString()
        : '';
    } catch {
      return '';
    }
  }

  private applyDocumentBranding(branding: DeploymentBrandingDto): void {
    const documentElement = this.documentRef.documentElement;
    delete documentElement.dataset['deploymentTheme'];
    if (!this.pagePath) {
      this.applyDefaultMetadata(branding);
      this.applyDocumentUrl(this.router.url);
    }
    const metadataLogoUrl = this.absoluteLogoUrl(branding.logoUrl);
    const logoMediaType = this.logoMediaType(branding.logoUrl);
    this.setLinkHref('link[rel~="icon"]', branding.logoUrl);
    this.setLinkType('link[rel~="icon"]', logoMediaType);
    this.setLinkHref('link[rel="apple-touch-icon"]',
      metadataLogoUrl === this.absoluteLogoUrl('assets/logo/heart.webp')
        ? 'assets/icon/apple-touch-icon.png'
        : branding.logoUrl);
    const deploymentThemeColor =
      this.documentRef.defaultView
        ?.getComputedStyle(documentElement)
        .getPropertyValue('--deployment-brand-primary')
        .trim()
      || '#7446f2';
    const themeColor = this.documentRef.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]'
    );
    if (themeColor) {
      themeColor.content = deploymentThemeColor;
    }
    this.applyWebManifestBranding(branding, deploymentThemeColor);
    this.publishServiceWorkerBranding(branding);
  }

  private applyWebManifestBranding(
    branding: DeploymentBrandingDto,
    themeColor: string
  ): void {
    const manifestLink = this.documentRef.querySelector<HTMLLinkElement>(
      'link[rel="manifest"]'
    );
    const windowRef = this.documentRef.defaultView;
    if (
      !manifestLink
      || !windowRef
      || typeof windowRef.URL?.createObjectURL !== 'function'
      || typeof windowRef.Blob !== 'function'
    ) {
      return;
    }
    const logoUrl = this.absoluteLogoUrl(branding.logoUrl);
    const logoMediaType = logoUrl
      ? this.logoMediaType(branding.logoUrl) || 'image/png'
      : '';
    const usesBundledLogo = logoUrl === this.absoluteLogoUrl('assets/logo/heart.webp');
    const manifest = {
      name: branding.productName,
      short_name: Array.from(branding.productName).slice(0, 24).join(''),
      description: branding.homeLabel,
      display: 'standalone',
      orientation: 'portrait',
      // Relative URLs cannot resolve against this manifest's blob: URL.
      scope: new URL('.', this.documentRef.baseURI).href,
      start_url: new URL('.', this.documentRef.baseURI).href,
      background_color: '#f5f6fb',
      theme_color: themeColor,
      // The inline logo has no maskable safe area and is not a 192/512px icon.
      // Keep the supplied app icons for the bundled brand; let Chrome frame
      // custom logos without claiming dimensions or a maskable-safe layout.
      icons: usesBundledLogo
        ? [192, 512].map(size => ({
            src: this.absoluteLogoUrl(`assets/icon/android-chrome-${size}x${size}.webp`),
            sizes: `${size}x${size}`,
            type: 'image/webp',
            purpose: 'any maskable'
          }))
        : logoUrl
          ? [{ src: logoUrl, type: logoMediaType, purpose: 'any' }]
        : []
    };
    const nextObjectUrl = windowRef.URL.createObjectURL(
      new windowRef.Blob(
        [JSON.stringify(manifest)],
        { type: 'application/manifest+json' }
      )
    );
    this.revokeManifestObjectUrl();
    this.manifestObjectUrl = nextObjectUrl;
    manifestLink.href = nextObjectUrl;
  }

  private revokeManifestObjectUrl(): void {
    if (!this.manifestObjectUrl) {
      return;
    }
    const urlApi = this.documentRef.defaultView?.URL;
    if (typeof urlApi?.revokeObjectURL === 'function') {
      urlApi.revokeObjectURL(this.manifestObjectUrl);
    }
    this.manifestObjectUrl = null;
  }

  private publishServiceWorkerBranding(
    branding: DeploymentBrandingDto
  ): void {
    const serviceWorker =
      this.documentRef.defaultView?.navigator.serviceWorker;
    if (!serviceWorker) {
      return;
    }
    const message = {
      type: 'DEPLOYMENT_BRANDING',
      branding: {
        productName: branding.productName,
        homeLabel: branding.homeLabel,
        logoUrl: this.absoluteLogoUrl(branding.logoUrl)
      }
    };
    const controller = serviceWorker.controller;
    controller?.postMessage(message);
    void serviceWorker.ready
      .then(registration => {
        const worker =
          registration.active
          ?? registration.waiting
          ?? registration.installing;
        if (worker && worker !== controller) {
          worker.postMessage(message);
        }
      })
      .catch(() => undefined);
  }

  private setMetaContent(selector: string, content: string): void {
    const meta = this.documentRef.querySelector<HTMLMetaElement>(selector);
    if (meta) {
      meta.content = content;
    }
  }

  private setLinkHref(selector: string, href: string): void {
    const link = this.documentRef.querySelector<HTMLLinkElement>(selector);
    if (link) {
      if (href) {
        link.setAttribute('href', href);
      } else {
        link.removeAttribute('href');
      }
    }
  }

  private setLinkType(selector: string, type: string): void {
    const link = this.documentRef.querySelector<HTMLLinkElement>(selector);
    if (!link) {
      return;
    }
    if (type) {
      link.type = type;
    } else {
      link.removeAttribute('type');
    }
  }

  private absoluteLogoUrl(logoUrl: string): string {
    if (!logoUrl) {
      return '';
    }
    if (/^data:image\//i.test(logoUrl)) {
      return logoUrl;
    }
    try {
      return new URL(logoUrl, this.documentRef.baseURI).toString();
    } catch {
      return logoUrl;
    }
  }

  applyPageMetadata(title: string, description: string, image: string, article: boolean): void {
    const url = new URL(this.router.url, this.documentRef.baseURI);
    if (this.pagePath === url.pathname) return;
    this.applyDocumentUrl(this.router.url);
    this.pagePath = url.pathname;
    this.applyMetadata(title, description, image, title, article);
  }

  private applyDefaultMetadata(branding: DeploymentBrandingDto): void {
    this.setMetaContent('meta[property="og:site_name"]', branding.productName);
    this.applyMetadata(branding.productName, branding.homeLabel, branding.logoUrl,
      branding.logoUrl ? `${branding.productName} logo` : '', false);
  }

  private applyMetadata(title: string, description: string, image: string, alt: string, article: boolean): void {
    const imageUrl = this.absoluteLogoUrl(image);
    this.documentRef.title = title;
    this.setMetaContent('meta[name="description"]', description);
    this.setMetaContent('meta[property="og:type"]', article ? 'article' : 'website');
    this.setMetaContent('meta[property="og:title"]', title);
    this.setMetaContent('meta[property="og:description"]', description);
    this.setMetaContent('meta[property="og:image"]', imageUrl);
    this.setMetaContent('meta[property="og:image:secure_url"]', imageUrl.startsWith('https://') ? imageUrl : '');
    this.setMetaContent('meta[property="og:image:type"]', this.logoMediaType(image));
    this.setMetaContent('meta[property="og:image:alt"]', alt);
  }

  private applyDocumentUrl(routeUrl: string): void {
    const url = new URL(routeUrl.replace(/^\//, ''), this.documentRef.baseURI);
    if (this.pagePath) {
      if (this.pagePath === url.pathname.replace(/\/$/, '')) return;
      this.pagePath = undefined;
      this.documentRef.head.querySelectorAll('link[hreflang][data-page],script[data-page][type="application/ld+json"]').forEach(node => node.remove());
      this.applyDefaultMetadata(this.brandingRef());
    }
    url.search = '';
    url.hash = '';
    this.setMetaContent('meta[property="og:url"]', url.href);
    this.setLinkHref('link[rel="canonical"]', url.href);
  }

  private logoMediaType(logoUrl: string): string {
    const dataMediaType =
      /^data:(image\/(?:png|jpeg|webp|gif));base64,/i.exec(logoUrl)?.[1];
    if (dataMediaType) {
      return dataMediaType.toLowerCase();
    }
    const path = logoUrl.split(/[?#]/, 1)[0].toLowerCase();
    if (path.endsWith('.png')) {
      return 'image/png';
    }
    if (path.endsWith('.jpg') || path.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (path.endsWith('.webp')) {
      return 'image/webp';
    }
    if (path.endsWith('.gif')) {
      return 'image/gif';
    }
    if (path.endsWith('.ico')) {
      return 'image/x-icon';
    }
    return '';
  }
}
