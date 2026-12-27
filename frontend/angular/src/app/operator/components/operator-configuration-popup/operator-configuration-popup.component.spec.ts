import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OverlayNavigationStore, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { FirebaseAppService } from '@common/app/shared/core/base/services/accounts/firebase-app.service';
import { SessionService } from '@common/app/shared/core/base/services/accounts/session.service';
import { OperatorEmailService } from '@common/app/shared/core/base/services/email/operator-email.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { FirebaseMessagingService } from '@common/app/shared/core/base/services/notifications/firebase-messaging.service';
import { OperatorConfigurationService } from '@common/app/shared/core/base/services/operator/operator-configuration.service';
import { OperatorUpdateService } from '@common/app/shared/core/base/services/operator/operator-update.service';
import { DeploymentConfigurationService } from '@common/app/shared/core/base/services/platform/deployment-configuration.service';
import { PwaService } from '@common/app/shared/core/base/services/platform/pwa.service';
import { DEFAULT_DEPLOYMENT_CONFIGURATION } from '@common/app/shared/core/contracts/platform/deployment-configuration.interface';
import { SeedOperatorConfigurationBuilder } from '@common/app/shared/core/local/seed/builders/operator/operator-configuration-seed.builder';
import { OperatorWorkspaceStore } from '@common/app/shared/ui/context/stores/operator/operator-workspace.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { OperatorConfigurationPopupComponent } from './operator-configuration-popup.component';

describe('Operator configuration editor', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('keeps HTTPS changes in the draft and removes unsaved certificate material when the popup closes', async () => {
    const { configuration } = SeedOperatorConfigurationBuilder.build({
      ...DEFAULT_DEPLOYMENT_CONFIGURATION, productName: 'Community', logoUrl: ''
    });
    const session = signal({ kind: 'demo', userId: 'owner' });
    const saveTlsConfiguration = vi.fn();
    TestBed.configureTestingModule({ providers: [
      provideUiTranslations(I18nService),
      { provide: I18nService, useValue: {
        revision: signal(0), currentLanguage: () => 'en', translate: (key: string) => key
      } },
      { provide: OperatorConfigurationService, useValue: {
        loadConfiguration: async () => configuration,
        loadTlsConfiguration: async () => ({
          capability: 'AVAILABLE', enabled: false, mode: 'MANUAL', domain: 'community.example.test',
          contactEmail: '', autoRenew: false, certificateConfigured: false
        }),
        saveTlsConfiguration
      } },
      { provide: DeploymentConfigurationService, useValue: {
        applyBranding: vi.fn(), applyPrivacyContact: vi.fn(), applySocialLinks: vi.fn()
      } },
      { provide: OperatorEmailService, useValue: { load: async () => ({ availableProviders: [] }) } },
      { provide: SessionService, useValue: { session, currentSession: session } },
      { provide: UserProfileStore, useValue: { activeUserProfile: signal({ id: 'owner' }) } },
      { provide: OperatorUpdateService, useValue: {} },
      { provide: PwaService, useValue: {} },
      { provide: FirebaseAppService, useValue: {} },
      { provide: FirebaseMessagingService, useValue: {} },
      { provide: ActivatedRoute, useValue: { snapshot: { data: {} } } },
      { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } }
    ] });
    const store = TestBed.inject(OperatorWorkspaceStore);
    const fixture = TestBed.createComponent(OperatorConfigurationPopupComponent);
    const host: HTMLElement = fixture.nativeElement;
    fixture.detectChanges();
    await vi.waitFor(() => expect(store.configuration()).not.toBeNull());
    fixture.detectChanges();
    await fixture.whenStable();
    const toggle = host.querySelector<HTMLButtonElement>('.operator-action-popup__tls-header button')!;
    expect(toggle.disabled).toBe(false);
    expect(host.querySelector('.operator-action-popup__tls-grid')).toBeNull();
    toggle.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const fields = host.querySelectorAll<HTMLTextAreaElement>('.operator-action-popup__tls-grid textarea');
    expect(fields).toHaveLength(2);
    fields.forEach((field, index) => {
      field.value = index ? 'temporary key' : 'temporary certificate';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    fixture.detectChanges();
    expect(store.tlsConfigurationDraft()).toMatchObject({
      enabled: true, certificate: 'temporary certificate', privateKey: 'temporary key'
    });
    expect(store.tlsConfiguration()?.enabled).toBe(false);
    expect(store.tlsConfigurationReady()).toBe(true);
    fixture.destroy();
    expect(store.tlsConfigurationDraft()).toMatchObject({ certificate: '', privateKey: '' });
    expect(saveTlsConfiguration).not.toHaveBeenCalled();
  });
});
