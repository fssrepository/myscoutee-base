import { Injectable, computed, signal } from '@platform/runtime';

export type ProfileSettingsPopup = 'privacy' | 'terms' | 'help';

@Injectable({ providedIn: 'root' })
export class ProfileStore<Extra extends string = never> {
  private readonly settingsPopupRef = signal<ProfileSettingsPopup | Extra | null>(null);
  private readonly privacyConsentRequiredKeyRef = signal('');

  readonly settingsPopup = this.settingsPopupRef.asReadonly();
  readonly privacyConsentRequired = computed(() => this.privacyConsentRequiredKeyRef().length > 0);
  readonly privacyConsentRequiredKey = this.privacyConsentRequiredKeyRef.asReadonly();

  openSettingsPopup(popup: ProfileSettingsPopup | Extra): void {
    this.settingsPopupRef.set(popup);
  }

  closeSettingsPopup(options: { force?: boolean; keepPrivacyOpen?: boolean } = {}): void {
    if (options.force !== true && options.keepPrivacyOpen === true && this.settingsPopupRef() === 'privacy') return;
    this.settingsPopupRef.set(null);
  }

  requirePrivacyConsent(key: string): void {
    this.privacyConsentRequiredKeyRef.set(key.trim());
  }

  clearPrivacyConsentRequirement(): void {
    this.privacyConsentRequiredKeyRef.set('');
  }
}
