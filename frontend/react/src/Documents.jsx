import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Accordion, DeploymentBrand, Indicator } from '@fssrepository/myscoutee-components';
import { sanitizeHtml } from '@shared/core/base/html-sanitizer';
import { AppUtils } from '@shared/core/base/app-utils';
import { resolveDeploymentPrivacyTokens } from '@shared/core/common/deployment-privacy-token.resolver';
import { documentSectionLead, HelpCenterRevisionDocumentViewerConfigConverter } from '@shared/ui/converters/app/help-center-revision-document-viewer.converter';
import { useSignal } from './runtime/reactive.js';

function acceptedVersion(keys) {
  try {
    const saved = JSON.parse(localStorage.getItem(keys.entryConsent));
    return saved?.accepted === true && saved.acceptedAtIso?.trim() ? saved.version : null;
  } catch { return null; }
}

function entryAudit(keys) {
  try {
    const entries = JSON.parse(localStorage.getItem(keys.entryConsentAudit));
    return Array.isArray(entries) ? entries : [];
  } catch { return []; }
}

export function acceptedEntry({ privacy, keys }, revision) {
  return acceptedVersion(keys) === 'privacy:' + privacy.revisionKey(revision);
}

export function entryConsentNotice({ privacy, keys }, revision) {
  const version = 'privacy:' + privacy.revisionKey(revision);
  const accepted = acceptedVersion(keys);
  if (accepted === version) return null;
  const last = entryAudit(keys).at(-1);
  if (last?.action === 'rejected') return last.version === version ? null : 'updated';
  return accepted ? 'updated' : 'missing';
}

export function recordEntry({ privacy, keys }, revision, accepted, selected) {
  const version = 'privacy:' + privacy.revisionKey(revision);
  const tsIso = new Date().toISOString();
  if (accepted) {
    privacy.saveEntryOptionalApprovals(revision, selected ?? [...privacy.optionalPrivacySectionIds(revision.sections)]);
    localStorage.setItem(keys.entryConsent, JSON.stringify({ version, accepted, acceptedAtIso: tsIso }));
  } else {
    if (!selected) privacy.saveEntryOptionalApprovals(revision, []);
    localStorage.removeItem(keys.entryConsent);
  }
  const entries = entryAudit(keys);
  entries.push({ tsIso, version, action: accepted ? 'accepted' : 'rejected', source: 'entry', userAgent: navigator.userAgent });
  localStorage.setItem(keys.entryConsentAudit, JSON.stringify(entries.slice(-100)));
}

function sectionHtml(content, contact, t, imageUrls) {
  const resolved = resolveDeploymentPrivacyTokens(content, contact, {
    dataControllerLabel: t('deployment.privacy.data.controller'),
    privacyContactEmailLabel: t('deployment.privacy.contact.email'),
    contactNotPublished: t('deployment.privacy.contact.not.published'),
    deletionEmailPrefix: t('deployment.privacy.deletion.email.prefix'),
    deletionEmailSuffix: t('deployment.privacy.deletion.email.suffix')
  });
  if (!resolved.includes('<img')) return sanitizeHtml(resolved);
  const template = document.createElement('template');
  template.innerHTML = sanitizeHtml(resolved);
  for (const image of template.content.querySelectorAll('img')) {
    const source = image.getAttribute('src') ?? '';
    const marker = source.indexOf('#lazy-src=');
    let ref = image.dataset.lazySrc;
    if (!ref && source.startsWith('data:image/gif;') && marker !== -1) {
      try { ref = decodeURIComponent(source.slice(marker + '#lazy-src='.length)); }
      catch { continue; }
    }
    if (ref?.startsWith('help-seeded-image:')) {
      const url = imageUrls.resolveSourceUrl(ref);
      if (url.startsWith('assets/help-center/explanations/')) image.setAttribute('src', url);
    }
    image.setAttribute('loading', 'lazy');
  }
  return sanitizeHtml(template.innerHTML);
}

export function DocumentContent({ revision, services, t, kind = 'privacy', selected = [], onChange, disabled }) {
  const [open, setOpen] = useState(revision.sections[0]?.id);
  const contact = useSignal(services.deployment.privacyContact);
  const { productName } = useSignal(services.deployment.branding);
  const config = HelpCenterRevisionDocumentViewerConfigConverter.convert({
    revision, titleFallback: kind === 'help' ? kind : kind + '.document.title',
    descriptionFallback: kind === 'terms' ? 'document.terms.description' : '',
    sectionMode: onChange ? 'privacy' : 'default', selectedSectionIds: selected
  });
  const html = useMemo(() => sectionHtml(revision.sections.find(section => section.id === open)?.contentHtml,
    contact, t, services.imageUrls), [revision, open, contact, t, services]);
  const items = config.sections.map(section => ({
    id: section.id, title: section.title, icon: section.icon, context: { ...section, blurb: documentSectionLead(section) }, open: section.id === open,
    selectable: section.toggleable, selected: section.selected,
    palette: section.tone === 'optional' ? 'blue' : section.tone === 'mandatory' ? 'amber' : 'slate'
  }));
  return <article className="base-document" data-i18n-ignore="">
    <h2>{t(config.title, { productName })} {revision.version > 0 && <small>v{revision.version}</small>}</h2>
    {config.description && <p>{t(config.description, { productName })}</p>}
    <Accordion model={{ items, labelSize: 'large', emptyTitle: t(kind + '.document.unavailable.title'),
      emptyDescription: t(kind + '.document.unavailable.description') }}
      onItemToggle={event => setOpen(event.open ? event.id : '')}
      onItemSelectionToggle={({ id, selected: enabled }) => {
        if (!disabled) onChange?.(enabled ? [...selected, id] : selected.filter(value => value !== id));
      }}
      renderItem={({ context: section }) => <>
        {section.blurb && <p>{section.blurb}</p>}
        {html && <div dangerouslySetInnerHTML={{ __html: html }} />}
        {!!section.points?.length && <ul>{section.points.map(point => <li key={point}>{point}</li>)}</ul>}
        {!!section.details?.length && <ul>{section.details.map(detail => <li key={detail}>{detail}</li>)}</ul>}
      </>}/>
  </article>;
}

export function DocumentPanel({ kind, services, user, t, close, required = false, initial }) {
  const { privacy, help } = services;
  const [revision, setRevision] = useState(null);
  const [selected, setSelected] = useState([]);
  const [original, setOriginal] = useState([]);
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const userId = kind === 'privacy' ? user?.id : null;
  const currentDocument = useRef(null);
  useEffect(() => {
    const request = { account: userId ? services.session.identity() : null };
    currentDocument.current = request;
    setRevision(null);
    setSaving(false);
    setError('');
    async function load() {
      const active = initial || (await help.preload(kind)).activeRevision;
      if (currentDocument.current !== request) return;
      if (!active) throw new Error('document.load.failed');
      if (userId) {
        const saved = await privacy.loadConsent(userId, active.id, active.version);
        if (currentDocument.current !== request) return;
        setApproved(privacy.isPrivacyConsentCurrent(saved, active));
        const allowed = privacy.optionalPrivacySectionIds(active.sections);
        const ids = [...new Set(saved?.approvedOptionalSectionIds ?? [])].filter(id => allowed.has(id));
        setOriginal(ids);
        setSelected(ids);
      }
      setRevision(active);
    }
    load().catch(() => { if (currentDocument.current === request) setError('document.load.failed'); });
    return () => { currentDocument.current = null; };
  }, [help, initial, kind, privacy, userId, services.session]);

  async function save() {
    // The authentication UID can differ from the server profile that owns consent.
    const request = currentDocument.current;
    const ownsConsent = () => request?.account && currentDocument.current === request
      && request.account === services.session.identity() && userId === services.users.peekCurrentUser()?.id;
    if (saving || !ownsConsent()) return;
    setError('');
    setSaving(true);
    try {
      const allowed = privacy.optionalPrivacySectionIds(revision.sections);
      const consent = await privacy.saveConsent({
        userId, revisionId: revision.id, revisionVersion: revision.version, source: 'settings',
        approvedOptionalSectionIds: [...new Set(selected)].filter(id => allowed.has(id)).sort(AppUtils.compareCodeUnits)
      });
      if (!ownsConsent()) return;
      if (privacy.isPrivacyConsentCurrent(consent, revision)) close();
      else setError('privacy.preferences.save.error');
    } catch {
      if (ownsConsent()) setError('privacy.preferences.save.error');
    } finally {
      if (currentDocument.current === request) setSaving(false);
    }
  }
  const dirty = selected.length !== original.length || selected.some(id => !original.includes(id));
  return <div className="stack">
    {!user && <a href="./"><DeploymentBrand/></a>}
    {!revision && !error && <div role="status" className="row">
      <Indicator state="loading" kind="load-ring"/>{t(kind + '.document.loading')}
    </div>}
    {revision && <DocumentContent {...{ kind, services, t, revision, selected }} disabled={saving} onChange={userId ? setSelected : null} />}
    {error && (revision ? <p className="error" role="alert">{t(error)}</p> :
      <div role="alert">
        <h2>{t(kind + '.document.unavailable.title')}</h2>
        <p>{t(kind + '.document.unavailable.description')}</p>
      </div>)}
    {revision && userId && (required || !approved || dirty) &&
      <button className="primary" type="button" onClick={save} disabled={saving}>
        {t(saving ? 'saving' : approved && !required ? 'privacy.preferences.save' : 'privacy.preferences.approve')}
      </button>}
  </div>;
}
