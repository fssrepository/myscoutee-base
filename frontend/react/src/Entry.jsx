import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { AppMenu, DeploymentBrand, Indicator, Popup } from '@fssrepository/myscoutee-components';
import { demoAutoSelection, demoSelectorModes } from '@shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { automaticPrivacyConsentEnabled } from '@shared/core/base/services/help/privacy-policy.service';
import { AppUtils } from '@shared/core/base/app-utils';
import { frontendUnavailable } from '@shared/core/common/backend-connectivity';
import { useSignal } from './runtime/reactive.js';
import { Guide } from './Guide.jsx';
import { Avatar } from './Avatar.jsx';
import { acceptedEntry, entryConsentNotice, recordEntry, DocumentContent } from './Documents.jsx';

export function passwordState(value) {
  const minimumLength = value.length >= 8;
  const number = /\d/.test(value);
  const letter = char => char.toLocaleUpperCase('en-US') !== char.toLocaleLowerCase('en-US');
  const hasLetter = [...value].some(letter);
  const symbol = [...value].some(char => !letter(char) && !/\d/.test(char));
  // The registration rule accepts Unicode letters. The strength score has
  // separate, historical criteria for mixed ASCII case and non-ASCII input.
  const score = Number(minimumLength) + Number(value.length >= 12) + Number(number)
    + Number(/[a-z]/.test(value) && /[A-Z]/.test(value)) + Number(/[^A-Za-z0-9]/.test(value));
  const level = value ? Math.min(4, Math.max(1, score)) : 0;
  const text = ['password.strength', 'password.strength.weak', 'password.strength.basic', 'good', 'password.strength.strong'][level];
  return { level, text, minimumLength, number, letter: hasLetter, symbol, valid: minimumLength && number && hasLetter };
}

export function emailValidation(email, password, confirm) {
  if (!AppUtils.isEmail(email.trim())) return 'firebase.auth.error.email.invalid';
  if (confirm === undefined) return password.length < 6 ? 'firebase.auth.error.password.minimum' : '';
  if (!passwordState(password).valid) return 'firebase.auth.error.password.rules';
  return password === confirm ? '' : 'firebase.auth.error.password.mismatch';
}

function Password({ t, name, value, onChange, busy, create }) {
  const [visible, setVisible] = useState(false);
  return <div className="actions">
    <label>{t(name === 'password' ? name : 'confirm.password')}
      <input type={visible ? 'text' : 'password'} name={name} data-guide-field={name} required
        value={value} onChange={event => onChange(event.target.value)} disabled={busy}
        autoComplete={create ? 'new-password' : 'current-password'}/>
    </label>
    <button type="button" disabled={busy} onClick={() => setVisible(!visible)}>
      {t(visible ? 'hide.password' : 'show.password')}
    </button>
  </div>;
}

function Login({ t, busy, onSubmit }) {
  const [mode, setMode] = useState('');
  const [error, setError] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const strength = useMemo(() => passwordState(password), [password]);
  const create = mode === 'create';
  function submit(event) {
    event.preventDefault();
    const email = event.currentTarget.elements.namedItem('email').value;
    const message = emailValidation(email, password, create ? confirm : undefined);
    setError(message);
    if (!message) onSubmit({ provider: 'email', emailMode: mode, email: email.trim(), password });
  }
  if (!mode) return <div className="stack" data-guide-field="providers">
    <button disabled={busy} onClick={() => onSubmit({ provider: 'google' })}>{t('continue.with.google')}</button>
    <button disabled title={t('facebook.login.coming.soon')}>{t('continue.with.facebook')} · {t('coming.soon')}</button>
    <button disabled={busy} onClick={() => setMode('sign-in')}>{t('continue.with.email')}</button>
    <p>{t('firebase.auth.provider.terms.prefix')} <a href="https://policies.google.com/terms" rel="noopener noreferrer" target="_blank">Google</a>
      {' '}{t('and')} <a href="https://www.facebook.com/legal/terms" rel="noopener noreferrer" target="_blank">Meta/Facebook</a>
      {t('firebase.auth.provider.terms.suffix')}</p>
  </div>;
  return <form className="stack" onSubmit={submit}>
    <button type="button" disabled={busy} onClick={() => { setMode(''); setPassword(''); setConfirm(''); setError(''); }}>{t('all.login.methods')}</button>
    <div className="actions" data-guide-field="account-mode">
      {['sign-in', 'create'].map(id => <button key={id} type="button" aria-pressed={id === mode} disabled={busy}
        onClick={() => { setMode(id); setError(''); if (id !== 'create') setConfirm(''); }}>{t(id === 'create' ? 'create.account' : 'login')}</button>)}
    </div>
    <label>{t('email')}<input type="email" name="email" data-guide-field="email" disabled={busy} autoComplete="email" required/></label>
    <Password {...{ t, busy, create }} name="password" value={password} onChange={setPassword}/>
    <label>{t(strength.text)}<meter min="0" max="4" value={strength.level}/></label>
    {create && <>
      <ul className="base-password-rules" data-guide-field="password-rules" aria-label={t('password.rules')}>
        {[
          ['password.minimum.8', strength.minimumLength], ['password.letter', strength.letter],
          ['password.number', strength.number], ['password.symbol.optional', strength.symbol],
          ['passwords.match', confirm.length > 0 && confirm === password]
        ].map(([label, met]) => <li key={label} data-met={met}>{met ? '✓' : '○'} {t(label)}</li>)}
      </ul>
      <Password {...{ t, busy, create }} name="confirmation" value={confirm} onChange={setConfirm}/>
    </>}
    {error && <p role="alert">{t(error)}</p>}
    <button disabled={busy} type="submit" data-guide-field="submit" className="primary">{t(busy ? 'connecting' : create ? 'create.account' : 'login')}</button>
  </form>;
}

export function Selector({ t, services, busy, onSelect, operator, request, onNewProfile }) {
  const initialMode = operator ? 'operator' : 'member';
  const [mode, setMode] = useState(initialMode);
  const modes = operator ? ['operator'] : demoSelectorModes(request?.selectableModes ?? ['member', 'admin', 'operator'], initialMode);
  const [users, setUsers] = useState();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [opening, setOpening] = useState(null);
  const [progress, setProgress] = useState(null);
  const pendingUser = useRef();
  const selectLoaded = useEffectEvent(user => choose(user));
  const seedMode = modes.length > 1 ? 'union' : mode;
  useEffect(() => {
    let current = true;
    setUsers(null);
    setError('');
    setProgress(null);
    async function discover() {
      await services.seedDemo(seedMode, undefined, state => { if (current) setProgress(state); });
      if (!current) return;
      const supplied = mode === initialMode ? request?.users : undefined;
      const result = supplied ?? await services.users.loadAvailableDemoUsers(mode);
      if (!current) return;
      setUsers(result.filter(user => user.name.trim() && (!request?.acceptsUser || request.acceptsUser(user, mode))));
      const selected = demoAutoSelection(result, mode, { mode: initialMode, autoSelectUserId: request?.autoSelectUserId });
      if (selected === null) setError('demo.session.open.error');
      else pendingUser.current = selected;
    }
    void discover().catch(() => { if (current) setError('demo.selector.unavailable.title'); });
    return () => { current = false; pendingUser.current = undefined; };
  }, [services, mode, retry, request, initialMode, seedMode]);

  // Consent can still be completing when a cached list arrives.
  useEffect(() => {
    if (busy || !pendingUser.current) return;
    const user = pendingUser.current;
    pendingUser.current = undefined;
    selectLoaded(user);
  }, [busy, users]);
  function choose(user) {
    setOpening(user);
    setProgress(null);
    onSelect(user.id.trim(), mode, setProgress);
  }
  const loading = busy && opening;
  const status = user => {
    const code = user.status?.trim().toUpperCase();
    return code === 'D' ? 'deleted' : code === 'B' ? 'blocked' : user.locationRequired ? 'location' : '';
  };
  const photo = user => <Avatar avatar={user} src={AppUtils.mediaImageVariantUrl(user.avatarUrl, 'small')}/>;
  return <div className="stack" data-guide-surface="landing.demo">
    {mode === 'member' && onNewProfile && <button disabled={busy || !users} onClick={onNewProfile}>{t('new.demo.profile')}</button>}
    {modes.length > 1 && <div className="actions">
      {modes.map(id => <button key={id} disabled={busy} aria-pressed={id === mode}
        onClick={() => setMode(id)}>{t(id === 'admin' ? 'admin.role.label' : id)}</button>)}
    </div>}
    {error ? <><p role="alert">{t(error)}</p>
        <button onClick={() => setRetry(retry + 1)}>{t('demo.selector.retry')}</button></> :
      loading || !users ? <div className="stack" role="status" aria-busy="true">
        <strong>{t(loading ? 'demo.session.opening.title' : 'demo.selector.loading.title')}</strong>
        {loading && <div className="row">{photo(opening)} {opening.name}</div>}
        {progress ? <>
          <span>{t(progress.label)} {progress.percent}%</span>
          <progress aria-label={t('demo.bootstrap.progress.aria')} max="100" value={progress.percent}/>
        </> : <Indicator kind="load-ring" state="loading"/>}
      </div> :
      !users.length ? <p>{t('demo.selector.empty.description')}</p> :
      <div className="base-profiles">{users.map(user => <button key={user.id} type="button" className="row"
        data-guide-field="member-card" data-user-id={user.id} disabled={busy} onClick={() => choose(user)}>
        {photo(user)}
        <span><strong>{user.name.trim()}</strong> <small>{t(user.gender === 'woman' ? 'woman' : 'man')} · {user.city?.trim() || t('needs.setup')}</small>
          {status(user) && <small>{t('demo.selector.status.' + status(user))}</small>}</span>
      </button>)}</div>}
  </div>;
}

export function entryStep(action, localMode, authMode) {
  const authenticate = (action !== 'explore' && authMode === 'firebase') || (action === 'operator' && !localMode);
  return authenticate ? 'login' : 'selector';
}

function ConsentBanner({ revision, privacy, t, busy, covered, updated, options, consent }) {
  const version = useSignal(privacy.activeVersionLabel);
  return <aside className="entry-consent" aria-labelledby="entry-consent-title" inert={covered}>
    <div>
      <h2 id="entry-consent-title">{revision.title || t('privacy.document.title')} <span>{version}</span></h2>
      <p>{updated ? t('privacy.consent.updated') : revision.description}</p>
    </div>
    <div className="actions">
      <button disabled={busy} onClick={options}>{t('privacy.consent.options')}</button>
      <button disabled={busy} onClick={() => consent(false)}>{t('privacy.consent.reject.all')}</button>
      <button className="primary" disabled={busy} onClick={() => consent(true)}>{t('privacy.consent.accept.all')}</button>
    </div>
  </aside>;
}

function EntryConsent({ revision, services, t, busy, consent }) {
  const [selected, setSelected] = useState(() => [...services.privacy.loadEntryOptionalApprovals(revision)]);
  return <>
    <DocumentContent {...{ revision, services, t, selected }} onChange={setSelected} disabled={busy}/>
    <div className="actions">
      <button disabled={busy} onClick={() => consent(false, selected)}>{t('cancel')}</button>
      <button className="primary" data-guide-field="entry-privacy-accept" disabled={busy}
        onClick={() => consent(true, selected)}>{t('privacy.consent.accept')}</button>
    </div>
  </>;
}

export function Entry({ services, t, options, environment, onLogin, message, route }) {
  const { privacy, session, firebase } = services;
  const redirect = new URL(route, location.origin).searchParams.get('redirect');
  const login = redirect?.split(/[?#]/, 1)[0] === '/operator' ? 'operator' : 'login';
  const [step, setStep] = useState('');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const revision = useSignal(privacy.activeRevision);
  const [ready, setReady] = useState(false);
  const [banner, setBanner] = useState();
  const online = useSignal(services.runtime.isOnline);
  const unavailable = useSignal(frontendUnavailable);
  const version = useSignal(services.pwa.appVersionLabel);
  const notice = useSignal(session.authNotice);
  const preparing = useRef(null);
  const preparePrivacy = useCallback(() => {
    // Landing and an immediate login click must observe the same policy load.
    if (!preparing.current) preparing.current = privacy.prepareOpen().finally(() => { preparing.current = null; });
    return preparing.current;
  }, [privacy]);
  useEffect(() => {
    void preparePrivacy().then(() => setReady(true)).catch(() => setError('Privacy content is not available right now.'));
    if (environment.firebaseLoginEnabled) void firebase.ensureFirebaseRuntime().catch(() => session.setFirebaseRuntimeAvailable(false));
  }, [environment, firebase, preparePrivacy, session]);
  useEffect(() => {
    if (ready) setBanner(automaticPrivacyConsentEnabled() && revision?.sections.length
      ? entryConsentNotice(services, revision) : null);
  }, [ready, revision, services]);
  async function run(work) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await work(); }
    catch { setError('entry.user.open.error'); }
    finally { setBusy(false); }
  }
  async function proceed(action) {
    await Promise.all([
      services.prepareWorkspace(),
      action !== 'explore' && environment.firebaseLoginEnabled ? firebase.ensureFirebaseRuntime() : null
    ]);
    setStep(entryStep(action, services.users.localModeEnabled, session.authMode));
  }
  const request = action => run(async () => {
    const active = await preparePrivacy().catch(() => null);
    if (!active) { setError('Privacy content is not available right now.'); return; }
    setPending(action);
    if (acceptedEntry(services, active)) return proceed(action);
    setStep('consent');
  });
  const consent = (accepted, selected) => run(async () => {
    try { recordEntry(services, revision, accepted, selected); }
    catch { setError('Privacy choices could not be saved.'); return; }
    setBanner(null);
    if (accepted && pending) await proceed(pending);
    else { setPending(''); setStep(''); }
  });
  // Only a host-provided request can preselect an account, and only in its original role.
  const selector = options.demoSelector?.mode === (pending === 'operator' ? 'operator' : 'member')
    ? options.demoSelector : undefined;
  const select = (id, mode, onProgress) => run(async () => {
    if (services.users.localModeEnabled) await services.seedDemo(mode, id, onProgress);
    else await services.users.prepareDemoUserSession(id, onProgress);
    const account = services.users.localModeEnabled ? session.startDemoSession(id) : await session.startTrackedDemoSession(id);
    if (account) await onLogin();
    else setError(session.authNotice() || 'demo.session.open.error');
  });
  const status = (error || message || notice) && <p className="error" role="alert">{t(error || message || notice)}</p>;
  return <main className="base-landing" data-guide-surface="landing.entry">
    <header className="base-header">
      <DeploymentBrand />
      <button className="primary" disabled={busy} onClick={() => request(login)} data-guide-field="entry-login">{t('landing.login')}</button>
    </header>
    <section className="base-hero">
      <h1 data-i18n-ignore="">{options.productName || document.title}</h1>
      <AppMenu kind="inline" layout="row" items={[{ id: 'explore', label: 'explore', icon: 'rocket_launch',
        kind: 'action', layout: 'action', palette: 'brand', disabled: busy || unavailable || !online }]}
        onItemSelect={() => request('explore')} />
      {!step && status}
    </section>
    <small>{version}</small>
    {banner && revision ? <ConsentBanner {...{ revision, privacy, t, busy, consent }}
      updated={banner === 'updated'} covered={step === 'consent'} options={() => setStep('consent')}/>
      : banner === null && !step && online && !unavailable && <Guide services={services} context="landing.entry" landing/>}
    {step && <Popup key={step} model={{
      title: { selector: selector?.title || 'select.demo.user', consent: 'privacy.document.title', login: 'login' }[step],
      subtitle: step === 'selector' ? selector?.subtitle || 'demo.selector.subtitle' : undefined,
      size: step === 'login' ? 'small' : 'wide', height: step === 'consent' ? 'full' : 'auto',
      showClose: !busy, closeOnBackdrop: !busy && step !== 'consent'
    }} onClose={() => {
      setStep('');
      setPending('');
      if (step === 'selector') selector?.onClose?.();
      void session.cancelFirebaseAccountLink();
    }}>
      {step === 'consent' && revision && <EntryConsent key={privacy.revisionKey(revision)}
        {...{ revision, services, t, busy, consent }}/>}
      {step === 'selector' && <Selector t={t} services={services} operator={pending === 'operator'} busy={busy}
        request={selector} onNewProfile={selector?.onNewProfile && (() => run(selector.onNewProfile))} onSelect={select} />}
      {step === 'login' && <Login t={t} busy={busy} onSubmit={request => run(async () => {
        if (await session.startAuthSession(request)) await onLogin();
      })}/>}
      {status}
    </Popup>}
  </main>;
}
