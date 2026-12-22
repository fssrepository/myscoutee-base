import { TestBed } from '@angular/core/testing';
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
