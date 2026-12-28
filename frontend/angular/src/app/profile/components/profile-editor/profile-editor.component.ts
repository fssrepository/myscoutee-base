import { ProfileEditorBodyComponent } from './profile-editor-body.component';
import type { ProfileEditorMenuContext } from '@common/app/shared/ui/converters/profile/profile-status-menu';
import type { ProfileStatus } from '@common/app/shared/core/common/constants';
import { ProfileHeaderCardConverter } from '@common/app/shared/ui/converters/profile/profile-header-card.converter';
import { IntegrationSettingsPopupComponent } from '../integration-settings-popup/integration-settings-popup.component';
import { Component, computed, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FormFlowComponent, ImageCarouselComponent, PopupComponent, type AppMenuItemSelectEvent, type HeaderCardModel, type FormFlowModel, type PopupModel } from '@fssrepository/myscoutee-components';
import { ProfileEditorStore } from '../../../shared/ui/context/stores/profile/profile-editor.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';

@Component({
  selector: 'app-profile-editor', standalone: true,
  imports: [ProfileEditorBodyComponent, IntegrationSettingsPopupComponent, FormsModule, FormFlowComponent, ImageCarouselComponent, PopupComponent],
  templateUrl: './profile-editor.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './profile-editor.component.scss'
})
export class ProfileEditorComponent {
  protected readonly apiOpen = signal(false);
  protected readonly panel = signal<'profile' | 'image'>('profile');
  protected readonly editor = inject(ProfileEditorStore);
  protected readonly profiles = inject(UserProfileStore);
  private readonly i18n = inject(I18nService);
  protected readonly compact = computed(() => this.profiles.activeUserIsAdmin() || this.profiles.activeUserIsOperator());
  protected readonly visibility = computed(() => this.compact() ? null : this.editor.draft().profileStatus ?? 'public');
  protected readonly popup = computed<PopupModel<ProfileEditorMenuContext>>(() => ({
    title: this.editor.onboarding() ? 'profile.setup' : this.profiles.activeUserIsOperator() ? 'Operator profile' : this.profiles.activeUserIsAdmin() ? "admin.profile" : "profile", size: 'wide', height: 'full', bodyLayout: 'fill', errorMessage: this.editor.error(),
    closeOnBackdrop: !this.editor.busy(), showClose: !this.editor.busy(), onClose: () => this.editor.close(),
    headerControls: [
      { id: 'profile-actions', kind: 'menu', menuKind: 'inline', panelAlign: 'end', items: [{
      id: 'profile-save', context: { kind: 'profileSave' }, guideId: 'profile-save', icon: 'done', kind: 'action', palette: 'green',
      ariaLabel: "save.profile", disabled: !this.editor.valid() || this.editor.busy(),
      progress: { state: this.editor.saving() ? 'loading' : this.editor.error() ? 'error' : null, shape: 'circle' }
    }] }],
    onMenuSelect: event => {
      const action = event.itemSelect.context;
      if (action?.kind === 'profileSave') void this.editor.save();
    }
  }));
  protected setStatus(profileStatus: ProfileStatus): void {
    if (!this.editor.busy() && !this.compact()) this.editor.draft.update(draft => ({ ...draft, profileStatus }));
  }
  protected readonly header = computed<HeaderCardModel>(() => {
    const user = this.profiles.activeUserProfile();
    if (!user) return {};
    const operator = this.profiles.activeUserIsOperator();
    const model = ProfileHeaderCardConverter.convert({ ...user, ...this.editor.draft() }, {
      admin: this.profiles.activeUserIsAdmin() || operator,
      headline: operator ? this.editor.draft().headline?.trim() || 'Operator workspace' : undefined,
      showEdit: true, editDisabled: this.editor.busy(), editAriaLabel: "open.image.editor",
      showRing: this.editor.saving(), ringState: 'loading'
    });
    return operator ? { ...model, badgeLabel: 'OPERATOR', metaIcon: 'settings_input_component' } : model;
  });
  protected readonly imagePopup: PopupModel = {
    title: "image.carousel.images", ariaLabel: "image.carousel.images", closeAriaLabel: "close",
    size: 'wide', height: 'full', bodyLayout: 'fill',
    onClose: () => this.panel.set('profile')
  };
  protected readonly form = computed<FormFlowModel>(() => ({
    title: this.i18n.translate('profile.edit'), header: false, layout: 'grouped', summary: { enabled: false },
    steps: [{ id: 'basics', title: 'basics', subtitle: 'profile.editor.basics.description', icon: 'badge', controls:
      this.profiles.activeUserIsAdmin() || this.profiles.activeUserIsOperator() ? [
        { id: 'full-name', kind: 'text', label: 'name', bind: 'name', required: true, placeholder: 'name' },
        { id: 'headline', kind: 'text', label: "headline", bind: 'headline', placeholder: "admin.workspace" },
        { id: 'about', kind: 'textarea', label: 'about', bind: 'about', rows: 3, maxLength: 160 }
      ] : [
        { id: 'name', bind: 'name', kind: 'text', label: this.i18n.translate('profile.name'), required: true, maxLength: 80 }
      ]
    }]
  }));
  protected openApi(event: AppMenuItemSelectEvent): void {
    event.sourceEvent.stopPropagation();
    this.apiOpen.set(true);
  }
  protected updateImages(images: string[]): void { this.editor.draft.update(draft => ({ ...draft, images })); }
}
