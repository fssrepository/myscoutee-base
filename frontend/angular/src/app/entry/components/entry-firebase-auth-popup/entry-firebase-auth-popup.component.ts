import { AppUtils } from '@common/app/shared/core/base/app-utils';
import { LandingGuideSurfaceDirective } from '../entry-landing/landing-guide-surface.directive';
import { Component, computed, EventEmitter, Input, Output, signal, ChangeDetectionStrategy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatRippleModule } from '@angular/material/core';
import { MatIconModule } from '@angular/material/icon';

import type {
  FirebaseAuthProvider,
  FirebaseAuthRequestDto,
  FirebaseEmailAuthMode
} from '@common/app/shared/core/contracts/accounts/user.interface';
import { I18nPipe } from '@fssrepository/myscoutee-components';

@Component({
  selector: 'app-entry-firebase-auth-popup',
  standalone: true,
  imports: [LandingGuideSurfaceDirective,
    FormsModule,
    MatRippleModule,
    MatIconModule,
    I18nPipe
  ],
  templateUrl: './entry-firebase-auth-popup.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './entry-firebase-auth-popup.component.scss'
})
export class EntryFirebaseAuthPopupComponent {
  @Input() open = false;
  @Input() busy = false;
  @Input() isMobileView = false;
  @Input() statusMessage = '';

  @Output() readonly closeRequested = new EventEmitter<void>();
  @Output() readonly authRequested = new EventEmitter<FirebaseAuthRequestDto>();

  protected authStep: 'providers' | 'email' = 'providers';
  protected emailMode: FirebaseEmailAuthMode = 'sign-in';
  protected email = '';
  protected readonly password = signal('');
  protected readonly passwordStrengthSegments = [1, 2, 3, 4];
  protected readonly passwordState = computed(() => this.checkPassword(this.password()));
  protected passwordConfirmation = '';
  protected passwordVisible = false;
  protected passwordConfirmationVisible = false;
  protected emailError = '';
  protected readonly googleTermsUrl = 'https://policies.google.com/terms';
  protected readonly facebookTermsUrl = 'https://www.facebook.com/legal/terms';

  protected requestClose(): void {
    this.closeRequested.emit();
  }

  protected requestProvider(provider: Exclude<FirebaseAuthProvider, 'email'>): void {
    this.emailError = '';
    this.authRequested.emit({ provider });
  }

  protected openEmail(): void {
    if (this.busy) {
      return;
    }
    this.authStep = 'email';
    this.emailMode = 'sign-in';
    this.emailError = '';
  }

  protected backToProviders(): void {
    if (this.busy) {
      return;
    }
    this.authStep = 'providers';
    this.emailError = '';
  }

  protected togglePasswordVisibility(): void {
    this.passwordVisible = !this.passwordVisible;
  }

  protected togglePasswordConfirmationVisibility(): void {
    this.passwordConfirmationVisible = !this.passwordConfirmationVisible;
  }

  protected setEmailMode(mode: FirebaseEmailAuthMode): void {
    if (this.busy) {
      return;
    }
    this.emailMode = mode;
    this.emailError = '';
    if (mode === 'sign-in') {
      this.passwordConfirmation = '';
    }
  }

  protected requestEmail(): void {
    if (this.busy) {
      return;
    }
    const normalizedEmail = this.email.trim();
    if (!this.isValidEmail(normalizedEmail)) {
      this.emailError = 'firebase.auth.error.email.invalid';
      return;
    }
    const password = this.password();
    if (this.emailMode === 'sign-in' && password.length < 6) {
      this.emailError = 'firebase.auth.error.password.minimum';
      return;
    }
    if (this.emailMode === 'create' && !this.passwordState().valid) {
      this.emailError = 'firebase.auth.error.password.rules';
      return;
    }
    if (this.emailMode === 'create' && password !== this.passwordConfirmation) {
      this.emailError = 'firebase.auth.error.password.mismatch';
      return;
    }
    this.emailError = '';
    this.authRequested.emit({
      provider: 'email',
      emailMode: this.emailMode,
      email: normalizedEmail,
      password
    });
  }

  private checkPassword(value: string) {
    const minimumLength = value.length >= 8;
    const number = /\d/.test(value);
    let letter = false;
    let symbol = false;
    for (const char of value) {
      if (char.toLocaleLowerCase('en-US') !== char.toLocaleUpperCase('en-US')) {
        letter = true;
      } else if (!/\d/.test(char)) {
        symbol = true;
      }
      if (letter && symbol) break;
    }
    // Preserve the strength meter's ASCII criteria and the Unicode registration rules.
    const score = Number(minimumLength) + Number(value.length >= 12)
      + Number(/[a-z]/.test(value) && /[A-Z]/.test(value))
      + Number(number) + Number(/[^A-Za-z0-9]/.test(value));
    const level = value ? Math.min(4, Math.max(1, score)) : 0;
    const text = ['password.strength', 'password.strength.weak', 'password.strength.basic',
      'good', 'password.strength.strong'][level];
    return { minimumLength, number, letter, symbol, valid: minimumLength && letter && number, level, text };
  }

  private isValidEmail(value: string): boolean {
    return AppUtils.isEmail(value);
  }
}
