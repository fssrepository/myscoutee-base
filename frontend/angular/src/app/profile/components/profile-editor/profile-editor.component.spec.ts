import { Component, Input, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FormFlowComponent, HeaderCardComponent, ImageCarouselComponent,
  OverlayNavigationStore, PopupComponent, provideUiTranslations
} from '@fssrepository/myscoutee-components';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { ProfileEditorStore } from '../../../shared/ui/context/stores/profile/profile-editor.store';
import { IntegrationSettingsPopupComponent } from '../integration-settings-popup/integration-settings-popup.component';
import { ProfileEditorBodyComponent } from './profile-editor-body.component';
import { ProfileEditorComponent } from './profile-editor.component';

@Component({ selector: 'app-integration-settings-popup', template: '' })
class IntegrationPanel {
  @Input() adminMode = false;
  @Input() roleReadOnly = false;
  readonly closed = output<void>();
}

function render(role: 'member' | 'admin' | 'operator' = 'member') {
  const active = signal<{ name: string; city: string } | null>({ name: 'Initial', city: 'Budapest' });
  const editor = {
    draft: signal({ name: 'Ada', headline: '', profileStatus: 'public' as string | undefined, images: [] as string[] }),
    onboarding: signal(false), saving: signal(false), busy: signal(false), valid: signal(true),
    uploading: signal(false), error: signal(''), save: vi.fn(), close: vi.fn()
  };
  TestBed.configureTestingModule({ providers: [
    provideUiTranslations(I18nService),
    { provide: I18nService, useValue: {
      revision: signal(0), currentLanguage: () => 'en', translate: (text: string) => text,
      translateParams: (text: string) => text
    } },
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
    { provide: ProfileEditorStore, useValue: editor },
    { provide: UserProfileStore, useValue: {
      activeUserProfile: active, activeUserId: () => 'ada', activeUserIsAdmin: () => role === 'admin',
      activeUserIsOperator: () => role === 'operator'
    } }
  ] });
  if (role !== 'member') TestBed.overrideComponent(ProfileEditorComponent, {
    remove: { imports: [IntegrationSettingsPopupComponent] }, add: { imports: [IntegrationPanel] }
  });
  const fixture = TestBed.createComponent(ProfileEditorComponent);
  fixture.detectChanges();
  const popup = () => fixture.debugElement.query(By.directive(PopupComponent)).componentInstance.model;
  const header = () => fixture.debugElement.query(By.directive(HeaderCardComponent)).componentInstance.model;
  const controls = () => fixture.debugElement.query(By.directive(FormFlowComponent)).componentInstance.model.steps[0].controls;
  return { fixture, editor, active, popup, header, controls };
}

describe('Profile editor', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('keeps the profile header when the host disables shortcuts', () => {
    TestBed.configureTestingModule({ providers: [
      provideUiTranslations(I18nService),
      { provide: I18nService, useValue: {
        revision: signal(0), currentLanguage: () => 'en', translate: (text: string) => text,
        translateParams: (text: string) => text
      } },
      { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } }
    ] });
    const fixture = TestBed.createComponent(ProfileEditorBodyComponent);
    fixture.componentRef.setInput('header', { title: 'Ada', initials: 'AD', showEdit: true });
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-guide-field=profile-shortcuts] button')).not.toBeNull();
    fixture.componentRef.setInput('actions', []);
    fixture.detectChanges();
    expect(host.querySelector('app-header-card')?.textContent).toContain('Ada');
    expect(host.querySelector('[data-guide-field=profile-shortcuts]')).toBeNull();
  });

  it('updates the member draft from the status menu and saves only on the explicit action', () => {
    const { editor, popup, header, controls, fixture, active } = render();
    expect(popup().title).toBe('profile');
    expect(header()).toMatchObject({ title: 'Ada', meta: 'Budapest', showEdit: true });
    expect(controls()).toMatchObject([{ bind: 'name', maxLength: 80 }]);
    editor.draft.update(d => ({ ...d, profileStatus: undefined }));
    expect(fixture.componentInstance['visibility']()).toBe('public');
    editor.busy.set(true);
    fixture.componentInstance['setStatus']('inactive');
    expect(editor.draft().profileStatus).toBeUndefined();
    editor.busy.set(false);
    const [actions] = popup().headerControls;
    expect(popup().headerControls).toHaveLength(1);
    const visibility = fixture.debugElement.query(By.css('[data-guide-field="profile-visibility"]'));
    expect(visibility.componentInstance.items.map((item: { value: string }) => item.value))
      .toEqual(['public', 'friends only', 'inactive']);
    visibility.triggerEventHandler('itemSelect', visibility.componentInstance.items[1]);
    expect(editor.draft()).toMatchObject({ profileStatus: 'friends only' });
    popup().onMenuSelect({ itemSelect: {} });
    expect(editor.save).not.toHaveBeenCalled();
    popup().onMenuSelect({ itemSelect: actions.items[0] });
    expect(editor.save).toHaveBeenCalledOnce();
    editor.onboarding.set(true);
    editor.saving.set(true);
    editor.busy.set(true);
    fixture.detectChanges();
    expect(popup()).toMatchObject({ title: 'profile.setup', showClose: false, closeOnBackdrop: false });
    expect(popup().headerControls[0].items[0]).toMatchObject({ disabled: true, progress: { state: 'loading' } });
    expect(header()).toMatchObject({ editDisabled: true, showRing: true });
    editor.error.set('Conflict');
    editor.saving.set(false);
    editor.busy.set(false);
    editor.valid.set(false);
    active.set(null);
    fixture.detectChanges();
    expect(header()).toEqual({});
    expect(popup().errorMessage).toBe('Conflict');
    expect(popup().headerControls[0].items[0]).toMatchObject({ disabled: true, progress: { state: 'error' } });
    popup().onClose();
    expect(editor.close).toHaveBeenCalledOnce();
  });

  it.each(['admin', 'operator'] as const)('uses the %s controls and opens the integration panel read-only', role => {
    const { popup, header, controls, fixture, editor } = render(role);
    expect(popup().title).toBe(role === 'admin' ? 'admin.profile' : 'Operator profile');
    expect(popup().headerControls).toHaveLength(1);
    expect(header()).toMatchObject({ badgeLabel: role.toUpperCase(), meta: role === 'admin' ? 'Admin workspace' : 'Operator workspace' });
    expect(controls()).toMatchObject([{ bind: 'name' }, { bind: 'headline' }, { bind: 'about' }]);
    editor.draft.update(d => ({ ...d, headline: '  Operations  ' }));
    fixture.detectChanges();
    expect(header().meta).toBe('Operations');
    const sourceEvent = new MouseEvent('click');
    const stop = vi.spyOn(sourceEvent, 'stopPropagation');
    fixture.debugElement.query(By.css('.profile-api-integration-action')).triggerEventHandler('itemSelect', { sourceEvent });
    fixture.detectChanges();
    expect(stop).toHaveBeenCalledOnce();
    const panel = fixture.debugElement.query(By.directive(IntegrationPanel));
    expect(panel.componentInstance).toMatchObject({ adminMode: role === 'admin', roleReadOnly: true });
    panel.triggerEventHandler('closed');
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(IntegrationPanel))).toBeNull();
  });

  it('retains the unsaved draft while uploading and closing the image editor', () => {
    const { fixture, editor } = render();
    fixture.debugElement.query(By.directive(HeaderCardComponent)).triggerEventHandler('edit');
    fixture.detectChanges();
    const image = fixture.debugElement.query(By.directive(ImageCarouselComponent));
    expect(image.componentInstance.uploadOwnerId).toBe('ada');
    image.triggerEventHandler('uploadingChange', true);
    expect(editor.uploading()).toBe(true);
    image.triggerEventHandler('ngModelChange', ['/new.webp']);
    image.triggerEventHandler('uploadingChange', false);
    expect(editor.draft()).toMatchObject({ name: 'Ada', images: ['/new.webp'] });
    fixture.debugElement.queryAll(By.directive(PopupComponent))[1].componentInstance.model.onClose();
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(ImageCarouselComponent))).toBeNull();
    expect(editor.draft().images).toEqual(['/new.webp']);
    expect(editor.close).not.toHaveBeenCalled();
  });
});
