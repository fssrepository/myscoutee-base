import React, { useEffect, useRef, useState } from 'react';
import { AppMenu, FormFlow, HeaderCard, ImageCarousel, Popup } from '@fssrepository/myscoutee-components';
import { AppUtils } from '@shared/core/base/app-utils';
import { ProfileHeaderCardConverter } from '@shared/ui/converters/profile/profile-header-card.converter';
import { profileStatusMenu, profileTypeMenu } from '@shared/ui/converters/profile/profile-status-menu';
import { Integrations } from './Integrations';

export function editedProfile(user, draft) {
  const name = draft.name.trim();
  if (!name || name.length > 80) return null;
  return {
    ...user, name, initials: AppUtils.initialsFromText(name), images: [...draft.images],
    profileType: draft.profileType ?? user.profileType,
    profileStatus: draft.profileStatus ?? user.profileStatus,
    about: draft.about ?? user.about, headline: draft.headline ?? user.headline,
    ...(user.profileStatus === 'onboarding' ? { profileStatus: 'public', deletedAtIso: null } : {})
  };
}

function profileForm(admin, t) {
  return {
    title: 'profile.edit', header: false, layout: 'grouped', summary: { enabled: false }, deferPreparation: false,
    steps: [{
      id: 'basics', title: 'basics', subtitle: 'profile.editor.basics.description', icon: 'badge',
      controls: [
        { id: admin ? 'full-name' : 'name', bind: 'name', kind: 'text', label: admin ? 'name' : 'profile.name',
          required: true, maxLength: 80, placeholder: t('name') },
        ...(admin ? [
          { id: 'headline', bind: 'headline', kind: 'text', label: 'headline', placeholder: t('admin.workspace') },
          { id: 'about', bind: 'about', kind: 'textarea', label: 'about', rows: 3, maxLength: 160 }
        ] : [])
      ]
    }]
  };
}

export function Profile(props) {
  return <Editor key={props.user.id} {...props} />;
}

function Editor(props) {
  const { services, identity, user, t, close, refreshUser } = props;
  const [draft, setDraft] = useState(() => ({
    name: user.name, profileType: user.profileType ?? 'standard', profileStatus: user.profileStatus, images: [...user.images ?? []],
    about: user.about, headline: user.headline
  }));
  const [section, setSection] = useState('profile');
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const operator = services.profiles.activeUserIsOperator();
  const admin = operator || services.profiles.activeUserIsAdmin();
  const busy = saving || uploading;
  const header = ProfileHeaderCardConverter.convert({ ...user, ...draft }, {
    admin, headline: operator ? draft.headline?.trim() || t('operator.workspace.title') : undefined,
    showEdit: true, editDisabled: busy, editAriaLabel: t('open.image.editor'), showRing: saving, ringState: 'loading'
  });
  const type = profileTypeMenu(draft.profileType);
  const visibility = profileStatusMenu(draft.profileStatus);
  const update = patch => setDraft(previous => ({ ...previous, ...patch }));

  async function save(event) {
    event.preventDefault();
    const current = services.profiles.activeUserProfile();
    if (busy || section !== 'profile' || current?.id !== user.id) return;
    // The other role's fields can change in the store while this editor is open.
    const profile = editedProfile(current, admin
      ? { ...draft, profileType: current.profileType, profileStatus: current.profileStatus }
      : { ...draft, about: current.about, headline: current.headline });
    if (!profile) return;
    const account = identity();
    setSaving(true);
    setError('');
    try {
      const saved = await services.users.saveUserProfile(profile);
      if (!saved) setError('profile.save.failed');
      else if (active.current && account === identity() && services.profiles.activeUserId() === user.id) {
        if (props.onSaved) await props.onSaved(saved);
        else { refreshUser(); close(); }
      }
    } catch { setError('profile.save.failed'); }
    finally { setSaving(false); }
  }

  const back = () => setSection('profile');
  const cancel = props.onCancel ?? close;
  return <>
    <Popup history={false} guideContext="profile" onClose={() => cancel?.()} model={{
      title: user.profileStatus === 'onboarding' ? 'profile.setup' : operator ? 'Operator profile' : admin ? 'admin.profile' : 'profile',
      size: 'wide', height: 'full', headerTone: 'accent', closeOnBackdrop: !busy, showClose: !busy
    }}>
      <form className="stack" onSubmit={save} aria-busy={busy} inert={section !== 'profile'} data-guide-surface="profile">
        <div className="profile-editor-header-card">
          <HeaderCard model={operator ? { ...header, badgeLabel: 'OPERATOR', metaIcon: 'settings_input_component' } : header}
            editGuideField="profile-photo" onEdit={() => setSection('images')} />
          {!admin && <div className="profile-visibility" data-guide-field="profile-visibility" data-visibility={draft.profileStatus}>
            <AppMenu {...visibility} kind={visibility.menuKind} disabled={busy}
              onItemSelect={({ context }) => update({ profileStatus: context.status })} />
          </div>}
        </div>
        <div className="row" data-guide-field="profile-shortcuts">
          {!admin && <AppMenu {...type} guideField="profile-type:trigger" kind={type.menuKind} disabled={busy}
            onItemSelect={({ context }) => update({ profileType: context.profileType })} />}
          <button type="button" data-guide-field="profile-api-integration" disabled={busy} onClick={() => setSection('integrations')}>{t('integration.title')}</button>
        </div>
        <div data-guide-field="profile-form">
          <FormFlow model={profileForm(admin, t)} value={draft} onChange={setDraft} saving={saving} disabled={busy} />
        </div>
        {error && <p role="alert" className="error">{t(error)}</p>}
        <div className="actions">
          <button type="button" disabled={busy} onClick={cancel}>{t('cancel')}</button>
          <button type="submit" className="primary" data-guide-field="profile-save"
            disabled={busy || !draft.name.trim() || draft.name.trim().length > 80}>{t('save.profile')}</button>
        </div>
      </form>
    </Popup>
    {section === 'images' && <Popup guideContext="profile" onClose={back} model={{
      title: 'image.carousel.images', size: 'wide', height: 'full', bodyLayout: 'fill',
      showClose: !busy, closeOnBackdrop: !busy
    }}>
      <div data-guide-field="profile-picture">
        <ImageCarousel images={draft.images} presentation="editor" disabled={saving}
          uploadOwnerId={user.id} onUploadingChange={setUploading}
          onImagesChange={images => update({ images })} ariaLabel="image.carousel.images" />
      </div>
    </Popup>}
    {section === 'integrations' && <Integrations {...props} nested close={back} />}
  </>;
}
