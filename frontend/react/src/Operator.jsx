import React, { useEffect, useState } from 'react';
import { AppMenu, FormFlow, ImageCarousel, Indicator, LinkInput } from '@fssrepository/myscoutee-components';
import { AppUtils } from '@shared/core/base/app-utils';
import { useSignal } from './runtime/reactive.js';

export function canSaveEmail(draft, persisted, credential) {
  if (!draft?.availableProviders.length || !persisted || (!draft.enabled && !persisted.enabled)) return false;
  const from = draft.fromEmail.trim();
  const name = draft.fromName.trim();
  const key = credential.trim();
  const validEmail = AppUtils.isEmail(from);
  if ((from && !validEmail) || from.length > 254 || name.length > 100 || key.length > 4096 || /[\r\n]/.test(key)) return false;
  if (draft.enabled && (!validEmail || (!draft.credentialConfigured && !key)
    || !draft.availableProviders.some(provider => provider.id === draft.providerId))) return false;
  return draft.enabled !== persisted.enabled || draft.providerId !== persisted.providerId
    || from !== persisted.fromEmail || name !== persisted.fromName || !!key;
}

function EmailSettings({ services: { email }, t }) {
  const [draft, setDraft] = useState();
  const [persisted, setPersisted] = useState();
  const [status, setStatus] = useState('');
  const [credential, setCredential] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    email.load().then(config => { if (current) { setDraft(config); setPersisted(config); } })
      .catch(() => { if (current) setStatus('operator.email.failed'); });
    return () => { current = false; };
  }, [email]);
  const edit = changes => { setDraft({ ...draft, ...changes }); setStatus(''); };
  const enabled = draft?.enabled;
  const valid = canSaveEmail(draft, persisted, credential);
  async function save(event) {
    event.preventDefault();
    if (busy || !valid) return;
    setBusy(true);
    setStatus('');
    try {
      const { enabled, revision, providerId, fromEmail, fromName } = draft;
      const result = await email.save({ expectedRevision: revision, enabled, providerId,
        fromEmail, fromName, credential, clearCredential: false });
      setDraft(result);
      setPersisted(result);
      setCredential('');
      setStatus('operator.email.saved');
    } catch { setStatus('operator.email.failed'); }
    finally { setBusy(false); }
  }
  return <form className="card" onSubmit={save}>
    <strong>{t('operator.email.title')}</strong>
    {draft && (!draft.availableProviders.length ? t('operator.email.backendRequired') : <>
      <label className="row"><input type="checkbox" checked={enabled} disabled={busy}
        onChange={() => edit({ enabled: !enabled })}/>{t('operator.email.enabled')}</label>
      {enabled && <>
        <label>{t('operator.email.provider')}<select value={draft.providerId} disabled={busy}
          onChange={event => { edit({ providerId: event.target.value, credentialConfigured: false }); setCredential(''); }}>
          <option value="">{t('operator.email.selectProvider')}</option>
          {draft.availableProviders.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></label>
        {['fromEmail', 'fromName'].map(name => <label key={name}>{t('operator.email.' + name)}
          <input disabled={busy} type={name === 'fromEmail' ? 'email' : 'text'} maxLength={name === 'fromEmail' ? 254 : 100}
            value={draft[name]} onChange={event => edit({ [name]: event.target.value })}/></label>)}
        <label>{t('operator.email.credential')}<input type="password" autoComplete="new-password" maxLength={4096}
          value={credential} disabled={busy} onChange={event => { setCredential(event.target.value); setStatus(''); }}
          placeholder={draft.credentialConfigured ? t('operator.email.credentialKept') : ''}/></label>
        <small>{t('operator.email.purpose')}</small>
      </>}
      {(enabled || persisted?.enabled) && <button disabled={busy || !valid} type="submit">{t('save')}</button>}
    </>)}
    {status && <p role={status === 'operator.email.failed' ? 'alert' : 'status'}>{t(status)}</p>}
  </form>;
}

function Actions({ controls, items }) {
  const entries = useSignal(items);
  return <AppMenu items={entries} kind="inline" layout="row" onItemSelect={event => controls.onAction(event)}/>;
}

function Tls({ controls, t, i18n }) {
  const store = controls.workspace;
  const config = useSignal(store.tlsConfiguration);
  const draft = useSignal(store.tlsConfigurationDraft);
  const job = useSignal(store.tlsJob);
  const disabled = useSignal(controls.configurationTlsDisabled);
  const save = useSignal(controls.showTlsSaveAction);
  if (!draft || !config) return null;
  const configured = config.certificateConfigured && config.mode === 'MANUAL'
    && config.domain === draft.domain.trim().toLowerCase();
  const label = key => t('operator.configuration.tls.' + key);
  return <fieldset className="stack" disabled={disabled}>
    <legend>{t('operator.configuration.tls')}</legend>
    {config.capability !== 'AVAILABLE' && <p role="alert">{t(config.unavailableReason || 'operator.configuration.tls.backend.unavailable')}</p>}
    <label className="row"><input type="checkbox" checked={draft.enabled}
      onChange={event => store.setTlsConfiguration({ enabled: event.target.checked })}/>{label('enabled')}</label>
    {draft.enabled && <>
      <label>{label('domain')}<input value={draft.domain}
        onChange={event => store.setTlsConfiguration({ domain: event.target.value })}/></label>
      <Actions controls={controls} items={controls.configurationTlsModeItems}/>
      {draft.mode === 'AUTOMATIC' ? <>
        <label>{label('contact.email')}<input type="email" value={draft.contactEmail}
          onChange={event => store.setTlsConfiguration({ contactEmail: event.target.value })}/></label>
        <Actions controls={controls} items={controls.configurationTlsAutoRenewItems}/>
      </> : ['certificate', 'privateKey'].map(name => <label key={name}>{label(name === 'privateKey' ? 'private.key' : 'certificate')}
        <textarea value={draft[name]} autoComplete="off" spellCheck={false}
          placeholder={label(configured ? 'credential.configured' : name === 'privateKey' ? 'private.key.placeholder' : 'certificate.placeholder')}
          onChange={event => store.setTlsConfiguration({ [name]: event.target.value })}/></label>)}
      {config.certificateConfigured && <small>{label('certificate.configured')}
        {config.updatedAt && ' · ' + i18n.formatLocalDateTime(config.updatedAt)}</small>}
      <Actions controls={controls} items={controls.configurationTlsTestActionItems}/>
    </>}
    {save && <Actions controls={controls} items={controls.configurationTlsSaveActionItems}/>}
    {job && <output>{t(job.message)}</output>}
  </fieldset>;
}

function Configuration({ controls, services, t }) {
  const store = controls.workspace;
  const draft = useSignal(store.configurationDraft);
  const config = useSignal(store.configuration);
  const disabled = useSignal(controls.configurationDisabled);
  const adminModel = useSignal(controls.configurationAdminEmailsFormModel);
  const adminValue = useSignal(controls.configurationAdminEmailsFormValue);
  const privacyModel = useSignal(controls.configurationPrivacyContactFormModel);
  const privacyValue = useSignal(controls.configurationPrivacyContactFormValue);
  const integrationLink = useSignal(controls.configurationIntegrationPublicBaseUrlConfig);
  const socialLink = useSignal(controls.socialLinkUrlConfig);
  const socialError = useSignal(store.configurationSocialLinksValidationKey);
  const integrationError = useSignal(store.configurationIntegrationValidationKey);
  const indexInvalid = useSignal(controls.brandingLogoCharacterIndexInvalid);
  const auth = useSignal(store.configurationAuthenticationTest);
  const messaging = useSignal(store.configurationMessagingTest);
  const token = useSignal(store.configurationMessagingDestinationToken);
  const label = key => t('operator.configuration.' + key);
  if (!draft || !config) return null;
  const section = (name, action, fields) => <fieldset disabled={disabled} className="stack">
    <legend>{label(name)}</legend>{fields}
    <Actions controls={controls} items={action}/>
  </fieldset>;
  return <>
    {config.capability !== 'AVAILABLE' && <p role="alert">{t(config.unavailableReason || 'operator.configuration.backend.unavailable')}</p>}
    <Tls controls={controls} t={t} i18n={services.i18n}/>
    {section('branding', controls.configurationBrandingActionItems, <>
      <ImageCarousel images={draft.branding.logoUrl ? [draft.branding.logoUrl] : []} slotCount={1} presentation="compact" mediaFit="contain"
        onImagesChange={images => controls.onBrandingLogoChange(images)} disabled={disabled}
        uploadOwnerId={store.configurationUploadOwnerId()} uploadEntityId="deployment-branding-logo" ariaLabel={label('branding.logo')}/>
      <small>{label('branding.logo.guidance')}</small>
      <label>{label('branding.product.name')}<input value={draft.branding.productName} maxLength={80}
        onChange={event => store.setConfigurationBranding({ productName: event.target.value })}/></label>
      <label>{label('branding.logo.character.index')}<input type="number" min="-1" aria-invalid={indexInvalid} value={draft.branding.logoCharacterIndex ?? ''}
        onChange={event => controls.onBrandingLogoCharacterIndexChange(event.target.value)}/></label>
      {indexInvalid && <p role="alert">{label('branding.logo.character.index.invalid')}</p>}
    </>)}
    {section('integration', controls.configurationIntegrationActionItems, <>
      <LinkInput config={integrationLink} disabled={disabled} value={draft.integration?.publicBaseUrl || ''}
        onChange={publicBaseUrl => store.setConfigurationIntegration({ publicBaseUrl })}/>
      {integrationError && <p role="alert">{t(integrationError)}</p>}
    </>)}
    {section('privacy.contact', controls.configurationPrivacyContactActionItems, <>
      <small>{label('privacy.contact.guidance')}</small>
      <FormFlow model={privacyModel} value={privacyValue} disabled={disabled}
        onChange={value => controls.onConfigurationPrivacyContactChange(value)}/>
    </>)}
    {section('admin', controls.configurationAdminEmailActionItems, <>
      <small>{label('admin.emails.description')}</small>
      <FormFlow model={adminModel} value={adminValue} disabled={disabled}
        onChange={value => controls.onConfigurationAdminEmailsChange(value)}/>
    </>)}
    <EmailSettings services={services} t={t}/>
    {section('social', controls.configurationSocialLinkActionItems, <>
      {!draft.socialLinks.length && <small>{label('social.empty')}</small>}
      {draft.socialLinks.map((site, index) => <div key={index} className="stack">
        {Object.entries({ provider: 32, label: 80, icon: 64, handle: 80 }).map(([name, limit]) =>
          <label key={name}>{label('social.' + name)}
            <input maxLength={limit} value={site[name] ?? ''} onChange={event => controls.setConfigurationSocialLink(index, {
              [name]: event.target.value || (name === 'icon' || name === 'handle' ? null : '')
            })}/>
          </label>)}
        <LinkInput config={socialLink} disabled={disabled} value={site.url}
          onChange={url => controls.setConfigurationSocialLink(index, { url })}/>
        <AppMenu kind="inline" items={controls.configurationSocialLinkRemoveItems(index)}
          onItemSelect={event => controls.onAction(event)}/>
      </div>)}
      {socialError && <p role="alert">{t(socialError)}</p>}
    </>)}
    {section('firebase.eyebrow', controls.configurationFirebaseSaveActionItems, <>
      {Object.entries(draft.firebase).map(([field, value]) => <label key={field}>
        {label('firebase.' + field.replace(/[A-Z]/g, c => '.' + c.toLowerCase()))}
        {field.endsWith('Credential') ?
          <textarea spellCheck={false} autoComplete="new-password" value={value}
            placeholder={label(config.firebase[field + 'Configured'] ? 'credential.registered' : 'credential.placeholder')}
            onChange={event => store.setConfigurationFirebase({ [field]: event.target.value })}/> :
          <input value={value} onChange={event => store.setConfigurationFirebase({ [field]: event.target.value })}/>}
      </label>)}
      <label>{label('test.messaging.destination')}<input type="password" autoComplete="off" value={token}
        onChange={event => store.setConfigurationMessagingDestinationToken(event.target.value)}/></label>
      <Actions controls={controls} items={controls.configurationFirebaseTestActionItems}/>
      {auth && <output>{t(auth.message)}</output>}{messaging && <output>{t(messaging.message)}</output>}
    </>)}
  </>;
}

function Updates({ services: { operator, i18n }, t }) {
  const update = useSignal(operator.deploymentUpdate);
  const busy = useSignal(operator.busyAction);
  const error = useSignal(operator.error);
  const progress = update?.progress;
  const phaseLabel = progress && t('operator.update.phase.' + progress.phase.toLowerCase());
  const failed = progress?.phase === 'FAILED' || !!error;
  const running = progress && !error && !['IDLE', 'COMPLETED', 'FAILED'].includes(progress.phase);
  const action = name => <button disabled={!!busy || running || (name === 'apply' && !update && !failed)}
    data-guide-field={'operator-' + name + '-update'} onClick={() => operator.runUpdateAction(name + '-update')}>
    {t('operator.update.' + name)}
  </button>;
  return <>
    {update && <>
      <div className="row">
        <span>{t('operator.update.current.version')} <strong>{update.currentVersion}</strong></span>
        <span>{t('operator.update.available.version')} <strong>{update.availableVersion}</strong></span>
      </div>
      {update.lastUpdatedAt && <small>{t('operator.update.last.updated')} {i18n.formatLocalDateTime(update.lastUpdatedAt)}</small>}
      {progress.phase === 'FAILED' ? <p role="alert">{t(progress.message || 'operator.update.error.failed')}</p>
        : progress.phase !== 'IDLE' && <div role="status">{phaseLabel} {progress.percent}%
        {progress.message && <p>{t(progress.message)}</p>}
        {progress.bytesTotal > 0 && <p>{i18n.formatBytes(progress.bytesDownloaded)} / {i18n.formatBytes(progress.bytesTotal)}</p>}
        <progress max={100} value={progress.percent} aria-label={phaseLabel}/>
      </div>}
    </>}
    <div className="actions">{action('refresh')}
      {(!update || update.updateAvailable || running || failed) && action('apply')}
      {(update?.rollback || failed || busy === 'rollback-update') && action('rollback')}
    </div>
  </>;
}

export default function Operator(props) {
  const { services, panel, t } = props;
  const store = services.operator;
  const [controls, setControls] = useState();
  const [loadError, setLoadError] = useState('');
  const error = useSignal(store.error);
  const notice = useSignal(store.notice);
  const busy = useSignal(store.busyAction);
  const update = useSignal(store.deploymentUpdate);
  useEffect(() => {
    let current = true;
    store.clearFeedback();
    if (panel === 'updates') void store.loadDeploymentUpdate();
    else {
      void store.loadConfiguration();
      services.operatorControls().then(value => { if (current) setControls(value); })
        .catch(() => { if (current) setLoadError('content.load.error.title'); });
    }
    return () => {
      current = false;
      store.clearConfigurationCredentialDrafts();
      store.clearFeedback();
    };
  }, [services, store, panel]);
  return <div className="stack" data-guide-surface={'operator.' + panel}>
    {busy && <Indicator state="loading" kind="load-ring"/>}
    {(error || loadError) && (panel !== 'updates' || update?.progress.phase !== 'FAILED') &&
      <p role="alert">{t(error || loadError)}</p>}
    {notice && <p role="status">{t(notice)}</p>}
    {panel === 'updates' ? <Updates {...props}/> : controls && <Configuration {...props} controls={controls}/>}
  </div>;
}
