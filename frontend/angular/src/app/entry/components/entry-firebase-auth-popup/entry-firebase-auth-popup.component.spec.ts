import { TestBed } from '@angular/core/testing';
import { provideUiTranslations } from '@fssrepository/myscoutee-components';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { EntryFirebaseAuthPopupComponent } from './entry-firebase-auth-popup.component';

describe('Email registration feedback', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('updates strength through ngModel and retains it across confirmation and visibility changes', async () => {
    const fixture = TestBed.createComponent(EntryFirebaseAuthPopupComponent);
    const host: HTMLElement = fixture.nativeElement;
    const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    find('.firebase-auth-provider-btn.email').click();
    fixture.detectChanges();
    find('[role=tab]:last-child').click();
    fixture.detectChanges();
    await fixture.whenStable();
    const update = (name: string, value: string) => {
      const field = find('input[name=' + name + ']') as HTMLInputElement;
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
    };
    const state = fixture.componentInstance['passwordState'];
    update('password', '1');
    expect(state().valid).toBe(false);
    update('password', 'Ééééééé1');
    const valid = state();
    expect(valid).toMatchObject({ valid: true, letter: true, symbol: false, level: 3 });
    expect(host.querySelectorAll('.firebase-password-strength-lines .active')).toHaveLength(3);
    update('passwordConfirmation', 'Ééééééé1');
    find('.firebase-auth-password-toggle').click();
    fixture.detectChanges();
    expect(state()).toBe(valid);
    expect(find('input[name=password]').getAttribute('type')).toBe('text');
    expect(host.querySelectorAll('.firebase-password-rules li.met')).toHaveLength(4);
    update('password', 'a1B!5678');
    expect(state().level).toBe(4);
    expect(find('.firebase-password-rules li:last-child').classList.contains('met')).toBe(false);
  });
});

describe('Firebase sign-in and registration requests', () => {
  afterEach(() => TestBed.resetTestingModule());

  function open() {
    TestBed.configureTestingModule({ providers: [
      provideUiTranslations(I18nService),
      { provide: I18nService, useValue: { revision: () => 0, currentLanguage: () => 'en', translate: (key: string) => key } }
    ] });
    const fixture = TestBed.createComponent(EntryFirebaseAuthPopupComponent);
    const host: HTMLElement = fixture.nativeElement;
    const requested = vi.fn();
    const closed = vi.fn();
    fixture.componentInstance.authRequested.subscribe(requested);
    fixture.componentInstance.closeRequested.subscribe(closed);
    const input = (name: string, value: string | boolean) => {
      fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
    };
    const field = (name: string) => host.querySelector<HTMLInputElement>('input[name=' + name + ']')!;
    const edit = (name: string, value: string) => {
      field(name).value = value;
      field(name).dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
    };
    const click = async (selector: string) => {
      host.querySelector<HTMLElement>(selector)!.click();
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const submit = () => {
      const event = new Event('submit', { bubbles: true, cancelable: true });
      host.querySelector('form')!.dispatchEvent(event);
      fixture.detectChanges();
      expect(event.defaultPrevented).toBe(true);
      return host.querySelector('.firebase-auth-error')?.textContent?.trim();
    };
    input('open', true);
    return { requested, closed, host, click, field, edit, submit, input, fixture };
  }

  it('only offers enabled providers, locks controls while connecting and surfaces an authentication notice', async () => {
    const { click, requested, input, host, closed } = open();
    await click('.firebase-auth-provider-btn.facebook');
    input('busy', true);
    await click('.firebase-auth-provider-btn.google');
    await click('.firebase-auth-provider-btn.email');
    expect(requested).not.toHaveBeenCalled();
    expect(host.querySelector('form')).toBeNull();
    input('busy', false);
    await click('.firebase-auth-provider-btn.google');
    expect(requested).toHaveBeenCalledExactlyOnceWith({ provider: 'google' });
    input('statusMessage', 'Sign-in unavailable');
    expect(host.querySelector('[role=status]')?.textContent).toContain('Sign-in unavailable');
    await click('.firebase-auth-panel');
    expect(closed).not.toHaveBeenCalled();
    await click('.popup-close');
    await click('.firebase-auth-backdrop');
    expect(closed).toHaveBeenCalledTimes(2);
    input('open', false);
    expect(host.querySelector('.firebase-auth-panel')).toBeNull();
  });

  it('checks email and sign-in minimum length, then emits a single normalized email request', async () => {
    const { click, requested, edit, submit, field, input } = open();
    await click('.firebase-auth-provider-btn.email');
    expect(field('password').autocomplete).toBe('current-password');
    edit('email', 'mail@invalid');
    edit('password', '12345');
    expect(submit()).toBe('firebase.auth.error.email.invalid');
    edit('email', '  test@example.test  ');
    expect(submit()).toBe('firebase.auth.error.password.minimum');
    edit('password', '123456');
    input('busy', true);
    submit();
    expect(requested).not.toHaveBeenCalled();
    input('busy', false);
    expect(submit()).toBeUndefined();
    expect(requested).toHaveBeenCalledExactlyOnceWith({
      provider: 'email', emailMode: 'sign-in', email: 'test@example.test', password: '123456'
    });
  });

  it('requires matching new passwords, including Unicode letters, without disclosing confirmation in the request', async () => {
    const { click, requested, edit, submit, field } = open();
    await click('.firebase-auth-provider-btn.email');
    await click('[role=tab]:last-child');
    expect(field('password').autocomplete).toBe('new-password');
    edit('email', 'test@example.test');
    for (const password of ['12345678', 'abcdefghi', 'a123']) {
      edit('password', password);
      expect(submit()).toBe('firebase.auth.error.password.rules');
    }
    edit('password', 'éőűáéőű1');
    edit('passwordConfirmation', 'éőűáéőű2');
    expect(submit()).toBe('firebase.auth.error.password.mismatch');
    expect(requested).not.toHaveBeenCalled();
    await click('input[name=passwordConfirmation] + button');
    expect(field('passwordConfirmation').type).toBe('text');
    expect(field('password').type).toBe('password');
    edit('passwordConfirmation', 'éőűáéőű1');
    expect(submit()).toBeUndefined();
    expect(requested).toHaveBeenCalledExactlyOnceWith({
      provider: 'email', emailMode: 'create', email: 'test@example.test', password: 'éőűáéőű1'
    });
  });

  it('clears the previous registration confirmation when leaving create mode and returns to the provider list', async () => {
    const { click, edit, field, host, submit, input } = open();
    await click('.firebase-auth-provider-btn.email');
    await click('[role=tab]:last-child');
    edit('passwordConfirmation', 'unchanged');
    expect(submit()).toBe('firebase.auth.error.email.invalid');
    await click('[role=tab]:first-child');
    expect(host.querySelector('.firebase-auth-error')).toBeNull();
    await click('[role=tab]:last-child');
    expect(field('passwordConfirmation').value).toBe('');
    input('busy', true);
    await click('.firebase-auth-back-btn');
    expect(host.querySelector('form')).not.toBeNull();
    input('busy', false);
    await click('.firebase-auth-back-btn');
    await click('.firebase-auth-provider-btn.email');
    expect(host.querySelector('[role=tab]:first-child')?.getAttribute('aria-selected')).toBe('true');
  });

  it('preserves the current step if an in-flight sign-in locks the form before buttons repaint', async () => {
    const { fixture, host, click, input, requested } = open();
    fixture.componentRef.setInput('busy', true);
    await click('.firebase-auth-provider-btn.email');
    expect(host.querySelector('form')).toBeNull();
    input('busy', false);
    await click('.firebase-auth-provider-btn.email');
    fixture.componentRef.setInput('busy', true);
    host.querySelector<HTMLButtonElement>('[role=tab]:last-child')!.click();
    host.querySelector<HTMLButtonElement>('.firebase-auth-back-btn')!.click();
    fixture.detectChanges();
    expect(host.querySelector('[role=tab]:first-child')?.getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('input[name=passwordConfirmation]')).toBeNull();
    expect(requested).not.toHaveBeenCalled();
  });
});
