import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { UI_BRANDING } from '@fssrepository/myscoutee-components';
import { HomeHeaderComponent } from './home-header.component';

describe('Home header', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('preserves branding while controls are hidden and forwards the selected action context', () => {
    const branding = signal({ productName: 'Vienna', logoUrl: '' });
    TestBed.configureTestingModule({ providers: [{ provide: UI_BRANDING, useValue: branding }] });
    const fixture = TestBed.createComponent(HomeHeaderComponent);
    const selected = vi.fn();
    fixture.componentInstance.itemSelect.subscribe(selected);
    const host: HTMLElement = fixture.nativeElement;
    fixture.detectChanges();
    expect(host.querySelector('.game-brand')?.getAttribute('aria-label')).toBe('Vienna home');
    expect(host.querySelector('.game-actions')).toBeNull();
    fixture.componentRef.setInput('items', [{ id: 'profile', label: 'Profile', context: { owner: 'alice' } }]);
    fixture.componentRef.setInput('showControls', false);
    branding.set({ productName: 'Vienna club', logoUrl: '' });
    fixture.detectChanges();
    expect(host.querySelector('.game-brand')?.getAttribute('aria-label')).toBe('Vienna club home');
    expect(host.querySelector('.game-actions')).toBeNull();
    fixture.componentRef.setInput('showControls', true);
    fixture.detectChanges();
    host.querySelector<HTMLButtonElement>('.game-actions button')!.click();
    expect(selected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'profile', context: { owner: 'alice' } }));
  });
});
